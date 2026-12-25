import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createSignedLinkToken } from '../src/auth/guard.js';
import { AbaBankStrategy } from '../src/banks/aba/abaStrategy.js';
import { BankStrategyFactory } from '../src/banks/factory.js';
import type { TdPlaidGateway } from '../src/banks/td/plaidClient.js';
import { TdBankStrategy } from '../src/banks/td/tdStrategy.js';
import { TrackerStore } from '../src/db/store.js';
import { FxConverter, type FxRateFetcher } from '../src/fx/converter.js';
import { createAppHttpServer } from '../src/http/server.js';
import { IngestionService, SETTING_SHEET_ID } from '../src/pipeline/ingestionService.js';
import type { ExpenseLedger } from '../src/sheets/googleSheets.js';
import type { EnrichedTransaction } from '../src/types/transaction.js';

const API_TOKEN = 'blackbox-api-token-abcdefghijklmnop';

/**
 * Pure black-box suite: asserts solely through HTTP status codes, headers, JSON bodies,
 * emitted Sheet rows (ledger sink), and emitted Telegram notifications (notify sink).
 */
describe('Black-box HTTP server and pipeline contract', () => {
  let closeServer: (() => Promise<void>) | null = null;
  let store: TrackerStore | null = null;

  afterEach(async () => {
    if (closeServer) {
      await closeServer();
      closeServer = null;
    }
    store?.close();
    store = null;
  });

  async function bootServer(options?: { failSheetOnce?: boolean; sheetConfigured?: boolean }) {
    store = new TrackerStore(':memory:');
    if (options?.sheetConfigured !== false) {
      store.setSetting(SETTING_SHEET_ID, 'sheet_blackbox_1234567890');
    }

    const sheetWrites: EnrichedTransaction[] = [];
    const telegramMessages: string[] = [];
    let shouldFailSheet = Boolean(options?.failSheetOnce);

    const ledger: ExpenseLedger = {
      serviceAccountEmail: 'bot@example.iam.gserviceaccount.com',
      initializeSheet: async (id) => ({
        spreadsheetId: id,
        title: 'Blackbox Sheet',
        url: `https://docs.google.com/spreadsheets/d/${id}/edit`,
        existingFingerprints: [],
      }),
      appendTransactions: async (_id, txs) => {
        if (shouldFailSheet) {
          shouldFailSheet = false;
          throw new Error('Google Sheets 503');
        }
        sheetWrites.push(...txs);
        return txs.length;
      },
    };

    const fx: FxRateFetcher = {
      async fetchRates(fromCurrency, date) {
        if (fromCurrency === 'CAD') return { usd: 0.72, cad: 1, rateDate: date };
        if (fromCurrency === 'KHR') return { usd: 0.00025, cad: 0.00035, rateDate: date };
        return { usd: 1, cad: 1.4, rateDate: date };
      },
    };

    const plaid: TdPlaidGateway = {
      isConfigured: () => true,
      createLinkToken: async () => 'link-blackbox-token',
      exchangePublicToken: async () => ({
        accessToken: 'access-blackbox-secret',
        itemId: 'item-blackbox',
        institutionName: 'TD Canada Trust',
      }),
      syncTransactions: async () => ({
        accounts: [{ account_id: 'acc_1', name: 'Cash Back Visa', mask: '9988' } as never],
        added: [
          {
            transaction_id: 'plaid_tx_1',
            account_id: 'acc_1',
            amount: 14.0,
            iso_currency_code: 'CAD',
            date: '2026-12-25',
            authorized_date: '2026-12-24',
            merchant_name: 'Tim Hortons',
            name: 'TIM HORTONS #1042',
            pending: false,
          } as never,
        ],
        modified: [],
        nextCursor: 'cursor_1',
      }),
    };

    const factory = new BankStrategyFactory([
      new AbaBankStrategy(),
      new TdBankStrategy(store, plaid),
    ]);
    const ingestion = new IngestionService(factory, new FxConverter(store, fx), store, ledger);

    const server = createAppHttpServer({
      apiAuthToken: API_TOKEN,
      allowedTelegramUserId: 4242,
      factory,
      ingestion,
      store,
      plaid,
      notifyUser: async (msg) => {
        telegramMessages.push(msg);
      },
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    closeServer = () => new Promise<void>((resolve) => server.close(() => resolve()));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    return { baseUrl, sheetWrites, telegramMessages };
  }

  it('enforces HTTP method, auth, route, and secret-free health contracts', async () => {
    const { baseUrl } = await bootServer();

    const health = await fetch(`${baseUrl}/health`);
    expect(health.status).toBe(200);
    expect(health.headers.get('x-content-type-options')).toBe('nosniff');
    const healthText = await health.text();
    expect(healthText).not.toContain(API_TOKEN);
    expect(JSON.parse(healthText)).toEqual({ status: 'ok' });

    const authHealth = await fetch(`${baseUrl}/health`, {
      headers: { Authorization: `Bearer ${API_TOKEN}` },
    });
    expect(authHealth.status).toBe(200);
    const authHealthText = await authHealth.text();
    expect(authHealthText).not.toContain(API_TOKEN);
    expect(JSON.parse(authHealthText)).toEqual({
      status: 'ok',
      db: 'ok',
      banks: ['aba', 'td'],
      unsyncedOutboxCount: 0,
    });

    const wrongMethods: Array<[string, string, string]> = [
      ['POST', '/health', 'GET'],
      ['GET', '/api/webhooks/batch', 'POST'],
      ['GET', '/api/webhooks/aba', 'POST'],
      ['POST', '/plaid/link', 'GET'],
      ['GET', '/api/plaid/exchange', 'POST'],
    ];
    for (const [method, path, allow] of wrongMethods) {
      const res = await fetch(`${baseUrl}${path}`, { method });
      expect(res.status).toBe(405);
      expect(res.headers.get('allow')).toBe(allow);
    }

    // Unknown bank must return 401 before auth and 404 after auth
    const unauthUnknown = await fetch(`${baseUrl}/api/webhooks/scotiabank`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(unauthUnknown.status).toBe(401);

    const authUnknown = await fetch(`${baseUrl}/api/webhooks/scotiabank`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${API_TOKEN}` },
      body: '{}',
    });
    expect(authUnknown.status).toBe(404);

    const missingRoute = await fetch(`${baseUrl}/does-not-exist`);
    expect(missingRoute.status).toBe(404);
  });

  it('returns 400 when Google Sheet is unconfigured instead of crashing', async () => {
    const { baseUrl } = await bootServer({ sheetConfigured: false });
    const res = await fetch(`${baseUrl}/api/webhooks/aba`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': API_TOKEN },
      body: JSON.stringify({ amount: 5, currency: 'USD', merchant: 'Coffee', receivedAt: '2026-12-24T12:00:00Z' }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      error: expect.stringContaining('/set_sheet'),
    });
  });

  it('completes end-to-end webhook -> outbox failure -> recovery -> batch dedup -> Plaid link flow via HTTP', async () => {
    const { baseUrl, sheetWrites, telegramMessages } = await bootServer({ failSheetOnce: true });
    const authHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${API_TOKEN}` };

    // 1. First webhook arrives while Sheets is transiently down -> accepted & queued
    const queuedRes = await fetch(`${baseUrl}/api/webhooks/aba`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        title: 'ABA Mobile',
        body: 'Paid CAD 14.00 (USD 10.12) at BROWN COFFEE with Visa *1234',
        receivedAt: '2026-12-24T08:00:00Z',
      }),
    });
    expect(queuedRes.status).toBe(200);
    expect(await queuedRes.json()).toMatchObject({
      ok: true,
      bank: 'aba',
      insertedCount: 1,
      queuedOutboxCount: 1,
    });
    expect(sheetWrites).toHaveLength(0);
    expect(telegramMessages[0]).toContain('[queued]');

    const healthDuringOutage = (await (
      await fetch(`${baseUrl}/health`, { headers: { Authorization: `Bearer ${API_TOKEN}` } })
    ).json()) as {
      unsyncedOutboxCount: number;
    };
    expect(healthDuringOutage.unsyncedOutboxCount).toBe(1);

    // 2. Batch endpoint arrives after Sheets recovers: flushes queued row + new row, skips dup + unknown bank
    const batchRes = await fetch(`${baseUrl}/api/webhooks/batch`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        events: [
          {
            bank: 'aba',
            title: 'ABA Mobile',
            body: 'Paid CAD 14.00 (USD 10.12) at BROWN COFFEE with Visa *1234',
            receivedAt: '2026-12-24T08:00:00Z',
          },
          {
            bank: 'td',
            source: 'apple_pay',
            amount: 14.0,
            currency: 'CAD',
            merchant: 'Tim Hortons',
            receivedAt: '2026-12-24T13:00:00Z',
          },
          {
            bank: 'invalidbank',
            amount: 99,
          },
        ],
      }),
    });
    expect(batchRes.status).toBe(200);
    expect(await batchRes.json()).toMatchObject({
      ok: false,
      processedEvents: 3,
      succeededEvents: 2,
      failedEvents: 1,
      insertedCount: 1,
      skippedDuplicateCount: 1,
      queuedOutboxCount: 0,
    });
    expect(sheetWrites).toHaveLength(2);
    expect(sheetWrites[0]).toMatchObject({ bank: 'aba', originalAmount: 14, originalCurrency: 'CAD' });
    expect(sheetWrites[1]).toMatchObject({ bank: 'td', originalAmount: 14, originalCurrency: 'CAD' });

    const healthRecovered = (await (
      await fetch(`${baseUrl}/health`, { headers: { Authorization: `Bearer ${API_TOKEN}` } })
    ).json()) as {
      unsyncedOutboxCount: number;
    };
    expect(healthRecovered.unsyncedOutboxCount).toBe(0);

    // 3. Plaid Link HTML + exchange triggers initial sync, reconciling against the Apple Pay tap above
    const unauthLink = await fetch(`${baseUrl}/plaid/link?token=bad`);
    expect(unauthLink.status).toBe(401);

    const linkToken = createSignedLinkToken(API_TOKEN, 'plaid-link-td', 300);
    const linkPage = await fetch(`${baseUrl}/plaid/link?token=${encodeURIComponent(linkToken)}`);
    expect(linkPage.status).toBe(200);
    expect(linkPage.headers.get('cache-control')).toBe('no-store');
    expect(linkPage.headers.get('referrer-policy')).toBe('no-referrer');
    expect(await linkPage.text()).toContain('link-blackbox-token');

    const exchangeRes = await fetch(`${baseUrl}/api/plaid/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: linkToken, publicToken: 'public-sandbox-123' }),
    });
    expect(exchangeRes.status).toBe(200);
    expect(await exchangeRes.json()).toEqual({ ok: true, institutionName: 'TD Canada Trust' });

    // Observable output: Plaid sync reconciled Tim Hortons instead of appending a 3rd row
    expect(sheetWrites).toHaveLength(2);
    expect(telegramMessages[telegramMessages.length - 1]).toContain('Initial sync logged 0 transaction(s).');

    // 4. Private /shortcuts mobile setup page requires signed token and never leaks API_AUTH_TOKEN
    expect((await fetch(`${baseUrl}/shortcuts`)).status).toBe(401);
    expect((await fetch(`${baseUrl}/shortcuts`, { method: 'POST' })).status).toBe(405);
    const shortcutsToken = createSignedLinkToken(API_TOKEN, 'shortcuts-setup', 300);
    const shortcutsRes = await fetch(`${baseUrl}/shortcuts?token=${encodeURIComponent(shortcutsToken)}`);
    expect(shortcutsRes.status).toBe(200);
    expect(shortcutsRes.headers.get('x-frame-options')).toBe('DENY');
    expect(shortcutsRes.headers.get('cache-control')).toBe('no-store');
    const shortcutsHtml = await shortcutsRes.text();
    expect(shortcutsHtml).toContain('/api/webhooks/aba');
    expect(shortcutsHtml).toContain('/api/webhooks/td');
    expect(shortcutsHtml).toContain('/api/webhooks/batch');
    expect(shortcutsHtml).not.toContain(API_TOKEN);
  });
});
