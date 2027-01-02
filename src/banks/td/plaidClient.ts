import {
  Configuration,
  CountryCode,
  PlaidApi,
  PlaidEnvironments,
  Products,
  type AccountBase,
  type Transaction as PlaidTransaction,
} from 'plaid';

export interface PlaidSyncBatch {
  added: PlaidTransaction[];
  modified: PlaidTransaction[];
  accounts: AccountBase[];
  nextCursor: string;
}

export interface TdPlaidGateway {
  isConfigured(): boolean;
  createLinkToken(
    clientUserId: string,
    options?: { accessToken?: string },
  ): Promise<string>;
  exchangePublicToken(
    publicToken: string,
    fallbackInstitutionName?: string,
  ): Promise<{
    accessToken: string;
    itemId: string;
    institutionName: string;
  }>;
  syncTransactions(accessToken: string, cursor: string | null): Promise<PlaidSyncBatch>;
}

export class PlaidGateway implements TdPlaidGateway {
  private readonly client: PlaidApi | null;
  private readonly countryCodes: CountryCode[];
  private readonly redirectUri?: string;

  constructor(options: {
    clientId?: string;
    secret?: string;
    env: 'sandbox' | 'production';
    countryCodes: string;
    redirectUri?: string;
  }) {
    this.countryCodes = options.countryCodes
      .split(',')
      .map((code) => code.trim().toUpperCase() as CountryCode)
      .filter(Boolean);
    this.redirectUri = options.redirectUri?.trim() || undefined;

    if (options.clientId && options.secret) {
      const config = new Configuration({
        basePath:
          options.env === 'production'
            ? PlaidEnvironments.production
            : PlaidEnvironments.sandbox,
        baseOptions: {
          headers: {
            'PLAID-CLIENT-ID': options.clientId,
            'PLAID-SECRET': options.secret,
          },
        },
      });
      this.client = new PlaidApi(config);
    } else {
      this.client = null;
    }
  }

  isConfigured(): boolean {
    return this.client !== null;
  }

  private requireClient(): PlaidApi {
    if (!this.client) {
      throw new Error(
        'Plaid is not configured yet. Add PLAID_CLIENT_ID and PLAID_SECRET to .env (Plaid Trial plan is free for CA/US up to 10 items).',
      );
    }
    return this.client;
  }

  async createLinkToken(
    clientUserId: string,
    options?: { accessToken?: string },
  ): Promise<string> {
    if (typeof clientUserId !== 'string' || !clientUserId.trim()) {
      throw new Error('clientUserId is required to create a Plaid link token.');
    }
    const client = this.requireClient();
    const accessToken = options?.accessToken?.trim();
    const response = await client.linkTokenCreate({
      user: { client_user_id: clientUserId.trim() },
      client_name: 'Trip Expense Tracker',
      ...(accessToken
        ? { access_token: accessToken }
        : { products: [Products.Transactions] }),
      country_codes: this.countryCodes.length > 0 ? this.countryCodes : [CountryCode.Ca],
      language: 'en',
      ...(this.redirectUri ? { redirect_uri: this.redirectUri } : {}),
    });
    return response.data.link_token;
  }

  async exchangePublicToken(
    publicToken: string,
    fallbackInstitutionName = 'TD Canada Trust',
  ): Promise<{
    accessToken: string;
    itemId: string;
    institutionName: string;
  }> {
    if (typeof publicToken !== 'string' || !publicToken.trim()) {
      throw new Error('publicToken is required for Plaid token exchange.');
    }
    const client = this.requireClient();
    const exchange = await client.itemPublicTokenExchange({
      public_token: publicToken.trim(),
    });
    const accessToken = exchange.data.access_token;
    const itemId = exchange.data.item_id;

    let institutionName = fallbackInstitutionName;
    try {
      const itemRes = await client.itemGet({ access_token: accessToken });
      const instId = itemRes.data.item.institution_id;
      if (instId) {
        const instRes = await client.institutionsGetById({
          institution_id: instId,
          country_codes: this.countryCodes.length > 0 ? this.countryCodes : [CountryCode.Ca],
        });
        institutionName = instRes.data.institution.name || institutionName;
      }
    } catch {
      // Keep default label if institution metadata lookup fails
    }

    return { accessToken, itemId, institutionName };
  }

  async syncTransactions(accessToken: string, cursor: string | null): Promise<PlaidSyncBatch> {
    if (typeof accessToken !== 'string' || !accessToken.trim()) {
      throw new Error('accessToken is required for Plaid transactions sync.');
    }
    const client = this.requireClient();
    const maxPages = 50;
    const initialCursor = cursor && cursor.trim() ? cursor.trim() : undefined;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const added: PlaidTransaction[] = [];
      const modified: PlaidTransaction[] = [];
      const accountsById = new Map<string, AccountBase>();
      let currentCursor = initialCursor;
      let hasMore = true;
      let page = 0;

      try {
        while (hasMore) {
          if (page >= maxPages) {
            throw new Error(`Plaid transactions/sync exceeded safety cap of ${maxPages} pages.`);
          }
          page += 1;

          const response = await client.transactionsSync({
            access_token: accessToken.trim(),
            cursor: currentCursor,
            count: 100,
          });

          if (Array.isArray(response.data.added)) {
            added.push(...response.data.added);
          }
          if (Array.isArray(response.data.modified)) {
            modified.push(...response.data.modified);
          }
          if (Array.isArray(response.data.accounts)) {
            for (const acc of response.data.accounts) {
              if (acc && typeof acc.account_id === 'string') {
                accountsById.set(acc.account_id, acc);
              }
            }
          }

          const nextCursor = typeof response.data.next_cursor === 'string'
            ? response.data.next_cursor
            : '';
          hasMore = Boolean(response.data.has_more);

          if (hasMore && (!nextCursor || nextCursor === currentCursor)) {
            throw new Error('Plaid transactions/sync stalled with an unchanged cursor.');
          }

          currentCursor = nextCursor || currentCursor;
        }

        return {
          added,
          modified,
          accounts: Array.from(accountsById.values()),
          nextCursor: currentCursor ?? cursor ?? '',
        };
      } catch (err) {
        const errorCode =
          typeof err === 'object' &&
          err !== null &&
          'response' in err &&
          typeof (err as { response?: { data?: { error_code?: unknown } } }).response?.data
            ?.error_code === 'string'
            ? (err as { response: { data: { error_code: string } } }).response.data.error_code
            : undefined;

        // Per Plaid docs, restart pagination from the original cursor once if data mutated mid-sync
        if (attempt === 0 && errorCode === 'TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION') {
          continue;
        }
        throw err;
      }
    }

    throw new Error('Plaid transactions/sync failed after mutation retry.');
  }
}
