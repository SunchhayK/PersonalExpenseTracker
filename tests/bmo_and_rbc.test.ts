import type { AddressInfo } from 'node:net';
import { google } from 'googleapis';
import type { AccountBase, Transaction as PlaidTransaction } from 'plaid';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSignedLinkToken } from '../src/auth/guard.js';
import { AbaBankStrategy } from '../src/banks/aba/abaStrategy.js';
import {
  parseBmoCsvText,
  parseBmoPdfText,
  parseBmoPlaidTransactions,
  parseBmoWebhook,
} from '../src/banks/bmo/bmoParser.js';
import { BmoBankStrategy } from '../src/banks/bmo/bmoStrategy.js';
import { BankStrategyFactory } from '../src/banks/factory.js';
import {
  parseRbcCsvText,
  parseRbcPdfText,
  parseRbcPlaidTransactions,
  parseRbcWebhook,
} from '../src/banks/rbc/rbcParser.js';
import { RbcBankStrategy } from '../src/banks/rbc/rbcStrategy.js';
import type { TdPlaidGateway } from '../src/banks/td/plaidClient.js';
import { TdBankStrategy } from '../src/banks/td/tdStrategy.js';
import { TrackerStore } from '../src/db/store.js';
import { FxConverter, type FxRateFetcher } from '../src/fx/converter.js';
import { createAppHttpServer } from '../src/http/server.js';
import { IngestionService, SETTING_SHEET_ID } from '../src/pipeline/ingestionService.js';
import { GoogleSheetsLedger, type ExpenseLedger } from '../src/sheets/googleSheets.js';
import type { EnrichedTransaction } from '../src/types/transaction.js';

const API_TOKEN = 'bmo-rbc-test-api-token-1234567890';

const noopPlaid: TdPlaidGateway = {
  isConfigured: () => false,
  createLinkToken: async () => 'link-unused',
  exchangePublicToken: async (_pt, fallback = 'TD Canada Trust') => ({
    accessToken: 'tok-unused',
    itemId: 'item-unused',
    institutionName: fallback,
  }),
  syncTransactions: async () => ({ added: [], modified: [], accounts: [], nextCursor: '' }),
};

describe('BMO and RBC bank strategies', () => {
  let closeServer: (() => Promise<void>) | null = null;
  let store: TrackerStore | null = null;

  afterEach(async () => {
    vi.restoreAllMocks();
    if (closeServer) {
      await closeServer();
      closeServer = null;
    }
    store?.close();
    store = null;
  });

  it('auto-detects BMO and RBC statements accurately without cross-bank hijacking', () => {
    store = new TrackerStore(':memory:');
    const factory = new BankStrategyFactory([
      new AbaBankStrategy(),
      new TdBankStrategy(store, noopPlaid),
      new BmoBankStrategy(store, noopPlaid),
      new RbcBankStrategy(store, noopPlaid),
    ]);

    expect(factory.listCodes()).toEqual(['aba', 'td', 'bmo', 'rbc']);

    // Generic filename with BMO credit card CSV header + merchant mentioning TD
    expect(
      factory.detectForDocument(
        'statement.csv',
        'Following data is valid as of 20261226093000\nItem #,Card #,Transaction Date,Posting Date,Transaction Amount,Description\n1,5191********4321,20261224,20261225,12.50,TD ATM FEE',
      )?.bankCode,
    ).toBe('bmo');

    // Generic filename with BMO chequing CSV header
    expect(
      factory.detectForDocument(
        'export.csv',
        'First Bank Card,Transaction Type,Date Posted,Transaction Amount,Description\n5007********1122,DEBIT,20261224,-8.50,COFFEE',
      )?.bankCode,
    ).toBe('bmo');

    // RBC Online Banking generic export filename ("csv12345.csv") + merchant mentioning BMO
    expect(
      factory.detectForDocument(
        'csv12345.csv',
        'Account Type,Account Number,Transaction Date,Cheque Number,Description 1,Description 2,CAD$,USD$\nVisa,4516********5678,12/24/2026,,BMO BRANCH CAFE,MONTREAL QC,-6.45,',
      )?.bankCode,
    ).toBe('rbc');

    // PDF statements
    expect(
      factory.detectForDocument('dec2026.pdf', 'Bank of Montreal Mastercard Statement January 2027')
        ?.bankCode,
    ).toBe('bmo');
    expect(
      factory.detectForDocument('dec2026.pdf', 'Royal Bank of Canada RBC Avion Visa Statement')
        ?.bankCode,
    ).toBe('rbc');
  });

  it('parses BMO credit card CSV, chequing CSV, PDF, Plaid sync, and webhooks', () => {
    const ccCsv = [
      'Following data is valid as of 20261226093000 (EST)',
      '',
      'Item #,Card #,Transaction Date,Posting Date,Transaction Amount,Description',
      "1,'5191********4321,20261224,20261225,24.50,METRO #123 MONTREAL QC",
      "2,'5191********4321,20261225,20261226,-15.00,UNIQLO MONTREAL REFUND",
      "3,'5191********4321,20261225,20261226,-500.00,PAYMENT RECEIVED - THANK YOU",
    ].join('\n');

    const ccTxs = parseBmoCsvText(ccCsv);
    expect(ccTxs).toHaveLength(2);
    expect(ccTxs[0]).toMatchObject({
      bank: 'bmo',
      date: '2026-12-24',
      cardLabel: 'BMO Mastercard *4321',
      merchant: 'METRO #123 MONTREAL QC',
      originalAmount: 24.5,
      originalCurrency: 'CAD',
      direction: 'expense',
      source: 'csv_statement',
    });
    expect(ccTxs[1]).toMatchObject({
      bank: 'bmo',
      date: '2026-12-25',
      cardLabel: 'BMO Mastercard *4321',
      originalAmount: 15,
      direction: 'refund',
    });

    const chequingCsv = [
      'Following data is valid as of 20261226093000 (EST)',
      'First Bank Card,Transaction Type,Date Posted, Transaction Amount,Description',
      "'5007********1122,DEBIT,20261224,-12.50,[PR]TIM HORTONS #1042",
      "'5007********1122,CREDIT,20261225,18.00,[PR]STORE REFUND",
      "'5007********1122,CREDIT,20261225,2500.00,[DS]PAYROLL DEPOSIT ACME INC",
    ].join('\n');
    const chqTxs = parseBmoCsvText(chequingCsv);
    expect(chqTxs).toHaveLength(2);
    expect(chqTxs[0]).toMatchObject({
      bank: 'bmo',
      cardLabel: 'BMO Debit *1122',
      merchant: 'TIM HORTONS #1042',
      originalAmount: 12.5,
      direction: 'expense',
    });
    expect(chqTxs[1]).toMatchObject({
      bank: 'bmo',
      merchant: 'STORE REFUND',
      originalAmount: 18,
      direction: 'refund',
    });

    const bmoPdf = `
      BANK OF MONTREAL MASTERCARD STATEMENT JAN. 2027
      Dec. 24 Dec. 25 METRO MONTREAL QC 31.20
      Dec. 26 Dec. 27 UNIQLO RETURN 12.00 CR
      Dec. 27 Dec. 28 PAYMENT RECEIVED - THANK YOU 400.00 CR
    `;
    const pdfTxs = parseBmoPdfText(bmoPdf);
    expect(pdfTxs).toHaveLength(2);
    expect(pdfTxs[0]).toMatchObject({
      bank: 'bmo',
      date: '2026-12-24',
      merchant: 'METRO MONTREAL QC',
      originalAmount: 31.2,
      direction: 'expense',
    });
    expect(pdfTxs[1]).toMatchObject({
      bank: 'bmo',
      date: '2026-12-26',
      originalAmount: 12,
      direction: 'refund',
    });

    const accounts = [
      { account_id: 'acc_bmo_1', name: 'CashBack Mastercard', mask: '4321' },
    ] as unknown as AccountBase[];
    const plaidTxs = [
      {
        transaction_id: 'bmo_tx_1',
        account_id: 'acc_bmo_1',
        pending: false,
        name: 'IGA EXTRA MONTREAL',
        merchant_name: 'IGA',
        amount: 42.15,
        iso_currency_code: 'CAD',
        date: '2026-12-25',
        authorized_date: '2026-12-24',
      },
      {
        transaction_id: 'bmo_tx_pending',
        account_id: 'acc_bmo_1',
        pending: true,
        name: 'PENDING CAFE',
        amount: 5.0,
        iso_currency_code: 'CAD',
        date: '2026-12-25',
      },
    ] as unknown as PlaidTransaction[];
    const parsedPlaid = parseBmoPlaidTransactions(plaidTxs, accounts);
    expect(parsedPlaid).toHaveLength(1);
    expect(parsedPlaid[0]).toMatchObject({
      bank: 'bmo',
      externalId: 'bmo_tx_1',
      cardLabel: 'BMO CashBack Mastercard *4321',
      merchant: 'IGA',
      originalAmount: 42.15,
    });

    const alert = parseBmoWebhook(
      {
        title: 'BMO Alerts',
        body: 'A purchase of $24.50 at METRO MONTREAL was authorized on your BMO Mastercard ending in 4321.',
        receivedAt: '2026-12-24T18:00:00Z',
      },
      'push_webhook',
    );
    expect(alert).toHaveLength(1);
    expect(alert[0]).toMatchObject({
      bank: 'bmo',
      merchant: 'METRO MONTREAL',
      cardLabel: 'BMO Mastercard *4321',
      originalAmount: 24.5,
      originalCurrency: 'CAD',
    });

    expect(
      parseBmoWebhook(
        { title: 'BMO', body: 'Your one-time verification code is 123456.' },
        'push_webhook',
      ),
    ).toHaveLength(0);
  });

  it('parses RBC dual-currency CSV, PDF, Plaid sync, and webhooks', () => {
    const rbcCsv = [
      'Account Type,Account Number,Transaction Date,Cheque Number,Description 1,Description 2,CAD$,USD$',
      'Visa,4516********5678,12/24/2026,,TIM HORTONS #1042,MONTREAL QC,-6.45,',
      'Visa,4516********5678,12/25/2026,,UNIQLO MONTREAL,REFUND,19.99,',
      'Visa,4516********5678,12/25/2026,,PAYMENT - THANK YOU / PAIEMENT - MERCI,,500.00,',
      'Visa,4516********5678,12/25/2026,,AMAZON.COM,SEATTLE WA,,-25.00',
      'Chequing,00001-1234567,12/25/2026,,PAYROLL DEPOSIT,EMPLOYER INC,3000.00,',
    ].join('\n');

    const csvTxs = parseRbcCsvText(rbcCsv);
    expect(csvTxs).toHaveLength(3);
    expect(csvTxs[0]).toMatchObject({
      bank: 'rbc',
      date: '2026-12-24',
      cardLabel: 'RBC Visa *5678',
      merchant: 'TIM HORTONS #1042 MONTREAL QC',
      originalAmount: 6.45,
      originalCurrency: 'CAD',
      direction: 'expense',
    });
    expect(csvTxs[1]).toMatchObject({
      bank: 'rbc',
      date: '2026-12-25',
      cardLabel: 'RBC Visa *5678',
      originalAmount: 19.99,
      originalCurrency: 'CAD',
      direction: 'refund',
    });
    expect(csvTxs[2]).toMatchObject({
      bank: 'rbc',
      date: '2026-12-25',
      merchant: 'AMAZON.COM SEATTLE WA',
      originalAmount: 25,
      originalCurrency: 'USD',
      direction: 'expense',
    });

    const rbcPdf = `
      ROYAL BANK OF CANADA VISA STATEMENT JANUARY 2027
      DEC 24 DEC 25 SECOND CUP MONTREAL QC $5.75
      DEC 26 DEC 27 BOOKSTORE MONTREAL -$14.50
      DEC 27 DEC 28 AUTOMATIC PAYMENT - THANK YOU -$350.00
    `;
    const pdfTxs = parseRbcPdfText(rbcPdf);
    expect(pdfTxs).toHaveLength(2);
    expect(pdfTxs[0]).toMatchObject({
      bank: 'rbc',
      date: '2026-12-24',
      originalAmount: 5.75,
      direction: 'expense',
    });
    expect(pdfTxs[1]).toMatchObject({
      bank: 'rbc',
      date: '2026-12-26',
      originalAmount: 14.5,
      direction: 'refund',
    });

    const accounts = [
      { account_id: 'acc_rbc_1', name: 'RBC Avion Visa Infinite', mask: '5678' },
    ] as unknown as AccountBase[];
    const plaidTxs = [
      {
        transaction_id: 'rbc_tx_1',
        account_id: 'acc_rbc_1',
        pending: false,
        name: 'STM METRO MONTREAL',
        merchant_name: 'STM',
        amount: 3.75,
        iso_currency_code: 'CAD',
        date: '2026-12-24',
      },
    ] as unknown as PlaidTransaction[];
    const parsedPlaid = parseRbcPlaidTransactions(plaidTxs, accounts);
    expect(parsedPlaid).toHaveLength(1);
    expect(parsedPlaid[0]).toMatchObject({
      bank: 'rbc',
      cardLabel: 'RBC Avion Visa Infinite *5678',
      merchant: 'STM',
      originalAmount: 3.75,
    });

    const alert = parseRbcWebhook(
      {
        title: 'RBC Mobile',
        body: 'A purchase of $18.75 was made at STARBUCKS on your RBC Visa ending in 5678.',
        receivedAt: '2026-12-24T17:00:00Z',
      },
      'push_webhook',
    );
    expect(alert).toHaveLength(1);
    expect(alert[0]).toMatchObject({
      bank: 'rbc',
      merchant: 'STARBUCKS',
      cardLabel: 'RBC Visa *5678',
      originalAmount: 18.75,
      originalCurrency: 'CAD',
    });
  });

  it('supports BMO and RBC over HTTP webhooks, Plaid link/exchange, reconciliation, and dashboard API', async () => {
    store = new TrackerStore(':memory:');
    store.setSetting(SETTING_SHEET_ID, 'sheet_bmo_rbc_1234567890');

    const sheetWrites: EnrichedTransaction[] = [];
    const ledger: ExpenseLedger = {
      serviceAccountEmail: 'bot@example.iam.gserviceaccount.com',
      initializeSheet: async (id) => ({
        spreadsheetId: id,
        title: 'Multi-bank Sheet',
        url: `https://docs.google.com/spreadsheets/d/${id}/edit`,
        existingFingerprints: [],
      }),
      appendTransactions: async (_id, txs) => {
        sheetWrites.push(...txs);
        return txs.length;
      },
    };

    const fx: FxRateFetcher = {
      async fetchRates(fromCurrency, date) {
        if (fromCurrency === 'CAD') return { usd: 0.72, cad: 1, rateDate: date };
        return { usd: 1, cad: 1.4, rateDate: date };
      },
    };

    const plaid: TdPlaidGateway = {
      isConfigured: () => true,
      createLinkToken: async () => 'link-multi-bank',
      exchangePublicToken: async (publicToken, fallback = 'TD Canada Trust') => ({
        accessToken: `access-${publicToken}`,
        itemId: `item-${publicToken}`,
        institutionName: fallback,
      }),
      syncTransactions: async (accessToken) => {
        if (accessToken === 'access-pub-bmo') {
          return {
            accounts: [{ account_id: 'acc_bmo', name: 'BMO Mastercard', mask: '4321' } as never],
            added: [
              {
                transaction_id: 'plaid_bmo_1',
                account_id: 'acc_bmo',
                amount: 22.0,
                iso_currency_code: 'CAD',
                date: '2026-12-25',
                authorized_date: '2026-12-24',
                merchant_name: 'Metro',
                name: 'METRO #123',
                pending: false,
              } as never,
            ],
            modified: [],
            nextCursor: 'cursor_bmo_1',
          };
        }
        return {
          accounts: [{ account_id: 'acc_rbc', name: 'RBC Avion Visa', mask: '5678' } as never],
          added: [
            {
              transaction_id: 'plaid_rbc_1',
              account_id: 'acc_rbc',
              amount: 16.5,
              iso_currency_code: 'CAD',
              date: '2026-12-25',
              authorized_date: '2026-12-24',
              merchant_name: 'Starbucks',
              name: 'STARBUCKS #88',
              pending: false,
            } as never,
          ],
          modified: [],
          nextCursor: 'cursor_rbc_1',
        };
      },
    };

    const factory = new BankStrategyFactory([
      new AbaBankStrategy(),
      new TdBankStrategy(store, plaid),
      new BmoBankStrategy(store, plaid),
      new RbcBankStrategy(store, plaid),
    ]);
    const ingestion = new IngestionService(factory, new FxConverter(store, fx), store, ledger);
    const server = createAppHttpServer({
      apiAuthToken: API_TOKEN,
      allowedTelegramUserId: 4242,
      factory,
      ingestion,
      store,
      plaid,
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    closeServer = () => new Promise<void>((resolve) => server.close(() => resolve()));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const authHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${API_TOKEN}` };

    // 1. Authenticated /health lists all 4 strategies
    const healthRes = await fetch(`${baseUrl}/health`, {
      headers: { Authorization: `Bearer ${API_TOKEN}` },
    });
    expect(await healthRes.json()).toMatchObject({
      status: 'ok',
      banks: ['aba', 'td', 'bmo', 'rbc'],
    });

    // 2. Apple Pay taps hit /api/webhooks/bmo and /api/webhooks/rbc
    const bmoTap = await fetch(`${baseUrl}/api/webhooks/bmo`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        source: 'apple_pay',
        amount: 22.0,
        currency: 'CAD',
        merchant: 'Metro',
        receivedAt: '2026-12-24T13:00:00Z',
      }),
    });
    expect(bmoTap.status).toBe(200);
    expect(await bmoTap.json()).toMatchObject({ ok: true, bank: 'bmo', insertedCount: 1 });

    const rbcTap = await fetch(`${baseUrl}/api/webhooks/rbc`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        source: 'apple_pay',
        amount: 16.5,
        currency: 'CAD',
        merchant: 'Starbucks',
        receivedAt: '2026-12-24T14:00:00Z',
      }),
    });
    expect(rbcTap.status).toBe(200);
    expect(await rbcTap.json()).toMatchObject({ ok: true, bank: 'rbc', insertedCount: 1 });

    // 3. Plaid Link & exchange for BMO saves connection under 'bmo' and reconciles tap
    const bmoToken = createSignedLinkToken(API_TOKEN, 'plaid-link-bmo', 300);
    const bmoLinkPage = await fetch(`${baseUrl}/plaid/link?token=${encodeURIComponent(bmoToken)}`);
    expect(bmoLinkPage.status).toBe(200);
    expect(await bmoLinkPage.text()).toContain('Connect BMO Bank of Montreal via Plaid');

    const bmoExch = await fetch(`${baseUrl}/api/plaid/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: bmoToken, publicToken: 'pub-bmo' }),
    });
    expect(bmoExch.status).toBe(200);
    expect(await bmoExch.json()).toEqual({ ok: true, institutionName: 'BMO Bank of Montreal' });
    expect(store.getPlaidConnection('bmo')?.cursor).toBe('cursor_bmo_1');

    // Replaying the same BMO token fails (single-use nonce)
    const bmoReplay = await fetch(`${baseUrl}/api/plaid/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: bmoToken, publicToken: 'pub-bmo' }),
    });
    expect(bmoReplay.status).toBe(401);

    // 4. Plaid Link & exchange for RBC saves connection under 'rbc' and reconciles tap
    const rbcToken = createSignedLinkToken(API_TOKEN, 'plaid-link-rbc', 300);
    const rbcLinkPage = await fetch(`${baseUrl}/plaid/link?token=${encodeURIComponent(rbcToken)}`);
    expect(rbcLinkPage.status).toBe(200);
    expect(await rbcLinkPage.text()).toContain('Connect RBC Royal Bank via Plaid');

    const rbcExch = await fetch(`${baseUrl}/api/plaid/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: rbcToken, publicToken: 'pub-rbc' }),
    });
    expect(rbcExch.status).toBe(200);
    expect(await rbcExch.json()).toEqual({ ok: true, institutionName: 'RBC Royal Bank' });
    expect(store.getPlaidConnection('rbc')?.cursor).toBe('cursor_rbc_1');

    // Both Plaid initial pulls reconciled against the earlier taps: still only 2 rows in sheet
    expect(sheetWrites).toHaveLength(2);
    expect(factory.listPullStrategies().map((s) => s.bankCode)).toEqual(['bmo', 'rbc']);

    // 5. Manual dashboard transactions support BMO and RBC with proper default card labels
    const manualBmo = await fetch(`${baseUrl}/api/dashboard/transactions`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        date: '2026-12-26',
        bank: 'bmo',
        merchant: 'Pharmaprix',
        originalAmount: 19.99,
        originalCurrency: 'CAD',
      }),
    });
    expect(manualBmo.status).toBe(201);
    expect((await manualBmo.json()).transaction).toMatchObject({
      bank: 'bmo',
      cardLabel: 'BMO Mastercard',
    });

    const manualRbc = await fetch(`${baseUrl}/api/dashboard/transactions`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        date: '2026-12-26',
        bank: 'rbc',
        merchant: 'Jean Coutu',
        originalAmount: 11.49,
        originalCurrency: 'CAD',
      }),
    });
    expect(manualRbc.status).toBe(201);
    expect((await manualRbc.json()).transaction).toMatchObject({
      bank: 'rbc',
      cardLabel: 'RBC Visa',
    });

    // 6. Shortcuts & dashboard pages expose BMO and RBC
    const shortcutsToken = createSignedLinkToken(API_TOKEN, 'shortcuts-setup', 300);
    const shortcutsHtml = await (
      await fetch(`${baseUrl}/shortcuts?token=${encodeURIComponent(shortcutsToken)}`)
    ).text();
    expect(shortcutsHtml).toContain('/api/webhooks/bmo');
    expect(shortcutsHtml).toContain('/api/webhooks/rbc');

    const dashboardHtml = await (await fetch(`${baseUrl}/dashboard`)).text();
    expect(dashboardHtml).toContain('<option value="bmo">BMO</option>');
    expect(dashboardHtml).toContain('<option value="rbc">RBC</option>');

    // 7. Re-running /plaid/link for an already-connected bank activates Plaid update mode
    const bmoUpdateToken = createSignedLinkToken(API_TOKEN, 'plaid-link-bmo', 300);
    const bmoUpdatePage = await fetch(
      `${baseUrl}/plaid/link?token=${encodeURIComponent(bmoUpdateToken)}`,
    );
    expect(bmoUpdatePage.status).toBe(200);
    expect(await bmoUpdatePage.text()).toContain('Reconnect BMO Bank of Montreal via Plaid');

    const bmoUpdateDone = await fetch(`${baseUrl}/api/plaid/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: bmoUpdateToken, updateMode: true }),
    });
    expect(bmoUpdateDone.status).toBe(200);
    expect(await bmoUpdateDone.json()).toEqual({
      ok: true,
      institutionName: 'BMO Bank of Montreal',
    });

    // 8. /plaid/oauth return route serves CSP-protected OAuth resume HTML
    const oauthRes = await fetch(`${baseUrl}/plaid/oauth?oauth_state_id=test-state`);
    expect(oauthRes.status).toBe(200);
    expect(oauthRes.headers.get('cache-control')).toBe('no-store');
    expect(await oauthRes.text()).toContain('receivedRedirectUri: window.location.href');
  });

  it('appends missing BMO Spend and RBC Spend rows to existing Google Sheet Summary tabs', async () => {
    const valuesAppend = vi.fn().mockResolvedValue({});
    const valuesGet = vi.fn().mockResolvedValue({
      data: {
        values: [
          ['Metric'],
          ['Total Spend'],
          ['ABA Bank Spend'],
          ['TD Canada Spend'],
          ['Total Transactions'],
        ],
      },
    });

    vi.spyOn(google, 'sheets').mockReturnValue({
      spreadsheets: {
        values: { get: valuesGet, append: valuesAppend },
      },
    } as never);

    const ledger = new GoogleSheetsLedger({
      email: 'bot@example.iam.gserviceaccount.com',
      privateKey: 'test-key',
    });

    const added = await ledger.ensureSummaryBankRows('sheet_existing_1234567890');
    expect(added).toBe(2);
    expect(valuesAppend).toHaveBeenCalledTimes(1);
    expect(valuesAppend.mock.calls[0]![0].requestBody.values).toEqual([
      [
        'BMO Spend',
        '=SUMIF(Transactions!C2:C,"BMO",Transactions!I2:I)',
        '=SUMIF(Transactions!C2:C,"BMO",Transactions!J2:J)',
      ],
      [
        'RBC Spend',
        '=SUMIF(Transactions!C2:C,"RBC",Transactions!I2:I)',
        '=SUMIF(Transactions!C2:C,"RBC",Transactions!J2:J)',
      ],
    ]);

    // Idempotent when both rows already exist
    valuesGet.mockResolvedValueOnce({
      data: {
        values: [
          ['Metric'],
          ['Total Spend'],
          ['ABA Bank Spend'],
          ['TD Canada Spend'],
          ['BMO Spend'],
          ['RBC Spend'],
          ['Total Transactions'],
        ],
      },
    });
    expect(await ledger.ensureSummaryBankRows('sheet_existing_1234567890')).toBe(0);
    expect(valuesAppend).toHaveBeenCalledTimes(1);
  });
});
