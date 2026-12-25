import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createSignedLinkToken,
  isAllowedTelegramUser,
  safeEqual,
  verifyApiToken,
  verifySignedLinkToken,
} from '../src/auth/guard.js';
import { parseAbaWebhook } from '../src/banks/aba/abaParser.js';
import { AbaBankStrategy } from '../src/banks/aba/abaStrategy.js';
import { BankStrategyFactory } from '../src/banks/factory.js';
import { stripControlChars } from '../src/banks/parsers/normalize.js';
import type { TdPlaidGateway } from '../src/banks/td/plaidClient.js';
import { TdBankStrategy } from '../src/banks/td/tdStrategy.js';
import { TrackerStore } from '../src/db/store.js';
import { FxConverter, type FxRateFetcher } from '../src/fx/converter.js';
import { MAX_BATCH_EVENTS, createAppHttpServer, type RateLimitConfig } from '../src/http/server.js';
import { IngestionService, SETTING_SHEET_ID } from '../src/pipeline/ingestionService.js';
import {
  sanitizeSheetCell,
  transactionToSheetRow,
  type ExpenseLedger,
} from '../src/sheets/googleSheets.js';
import type { EnrichedTransaction } from '../src/types/transaction.js';

const fixedFx: FxRateFetcher = {
  async fetchRates(fromCurrency, date) {
    return fromCurrency === 'CAD'
      ? { usd: 0.72, cad: 1, rateDate: date }
      : { usd: 1, cad: 1.4, rateDate: date };
  },
};

const stubPlaid: TdPlaidGateway = {
  isConfigured: () => true,
  createLinkToken: async () => 'link-token-test',
  exchangePublicToken: async () => ({
    accessToken: 'access-test',
    itemId: 'item-test',
    institutionName: 'TD Canada Trust',
  }),
  syncTransactions: async () => ({ added: [], modified: [], accounts: [], nextCursor: 'c1' }),
};

function createTestHarness(
  ledger: ExpenseLedger,
  token = 'secret-homeserver-token-12345',
  rateLimit?: RateLimitConfig | false,
) {
  const store = new TrackerStore(':memory:');
  store.setSetting(SETTING_SHEET_ID, 'sheet_12345678901234567890');
  const factory = new BankStrategyFactory([
    new AbaBankStrategy(),
    new TdBankStrategy(store, stubPlaid),
  ]);
  const ingestion = new IngestionService(factory, new FxConverter(store, fixedFx), store, ledger);
  const notifications: string[] = [];
  const server = createAppHttpServer({
    apiAuthToken: token,
    allowedTelegramUserId: 42,
    factory,
    ingestion,
    store,
    plaid: stubPlaid,
    rateLimit,
    notifyUser: async (msg) => {
      notifications.push(msg);
    },
  });
  return { store, factory, ingestion, notifications, server, token };
}

async function startServer(server: ReturnType<typeof createAppHttpServer>): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return `http://127.0.0.1:${port}`;
}

async function stopServer(server: ReturnType<typeof createAppHttpServer>): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

describe('Non-functional requirements', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('enforces single-user Telegram allowlist, timing-safe auth, expiring signed links, and Sheets formula sanitization', () => {
    expect(isAllowedTelegramUser(123456, 123456)).toBe(true);
    expect(isAllowedTelegramUser(999999, 123456)).toBe(false);
    expect(isAllowedTelegramUser(undefined, 123456)).toBe(false);
    expect(isAllowedTelegramUser(123456.5, 123456)).toBe(false);

    const secret = 'super-secret-homeserver-token-12345';
    expect(safeEqual(secret, secret)).toBe(true);
    expect(safeEqual(secret, 'short')).toBe(false);
    expect(verifyApiToken({ authorization: `Bearer ${secret}` }, secret)).toBe(true);
    expect(verifyApiToken({ 'x-api-key': secret }, secret)).toBe(true);
    expect(verifyApiToken({ authorization: 'Bearer wrong' }, secret)).toBe(false);
    expect(verifyApiToken({ authorization: `Bearer ${secret}` }, '')).toBe(false);
    expect(verifyApiToken({}, secret)).toBe(false);

    const linkToken = createSignedLinkToken(secret, 'plaid-link-td', 300);
    expect(verifySignedLinkToken(linkToken, secret, 'plaid-link-td')).toBe(true);
    expect(verifySignedLinkToken(linkToken, secret, 'wrong-purpose')).toBe(false);
    expect(verifySignedLinkToken(`${linkToken}x`, secret, 'plaid-link-td')).toBe(false);
    expect(
      verifySignedLinkToken(createSignedLinkToken(secret, 'plaid-link-td', 0), secret, 'plaid-link-td'),
    ).toBe(false);
    expect(
      verifySignedLinkToken(createSignedLinkToken(secret, 'plaid-link-td', -10), secret, 'plaid-link-td'),
    ).toBe(false);

    for (const dangerous of ['=SUM(A1:A2)', '+1+1', '-2+5', '@HYPERLINK("x")', '\tcmd', '\rcmd', '  =1+1']) {
      expect(sanitizeSheetCell(dangerous)).toBe(`'${dangerous}`);
    }
    expect(sanitizeSheetCell('Brown Coffee')).toBe('Brown Coffee');

    const row = transactionToSheetRow({
      fingerprint: 'fp_inj_1',
      date: '2026-12-24',
      occurredAt: '2026-12-24T12:00:00Z',
      bank: 'td',
      cardLabel: '+TD Visa',
      merchant: '=CMD|" /C calc"!A0',
      category: 'Other',
      originalAmount: 15.5,
      originalCurrency: 'CAD',
      direction: 'expense',
      amountUsd: 11.16,
      amountCad: 15.5,
      fxRateDate: '2026-12-24',
      source: 'push_webhook',
      notes: '@SUM(1,2)',
    });
    expect(row[3]).toBe("'+TD Visa");
    expect(row[4]).toBe("'=CMD|\" /C calc\"!A0");
    expect(row[13]).toBe("'@SUM(1,2)");
    // Numeric amount columns must remain numeric
    expect(row[6]).toBe(15.5);
    expect(row[8]).toBe(11.16);
    expect(row[9]).toBe(15.5);
  });

  it('enforces HTTP auth, status codes, and safe error responses without leaking secrets', async () => {
    const ledger: ExpenseLedger = {
      serviceAccountEmail: 'bot@example.iam.gserviceaccount.com',
      initializeSheet: async (id) => ({
        spreadsheetId: id,
        title: 'Trip',
        url: `https://docs.google.com/spreadsheets/d/${id}/edit`,
        existingFingerprints: [],
      }),
      appendTransactions: async (_id, txs) => txs.length,
    };
    const { store, server, token } = createTestHarness(ledger);
    const baseUrl = await startServer(server);
    cleanups.push(async () => {
      await stopServer(server);
      store.close();
    });

    const health = await fetch(`${baseUrl}/health`);
    expect(health.status).toBe(200);
    const healthBody = await health.text();
    expect(healthBody).not.toContain(token);
    expect(JSON.parse(healthBody)).toEqual({ status: 'ok' });

    const authHealth = await fetch(`${baseUrl}/health`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(authHealth.status).toBe(200);
    const authHealthBody = await authHealth.text();
    expect(authHealthBody).not.toContain(token);
    expect(JSON.parse(authHealthBody)).toEqual({
      status: 'ok',
      db: 'ok',
      banks: ['aba', 'td'],
      unsyncedOutboxCount: 0,
    });

    expect((await fetch(`${baseUrl}/health`, { method: 'POST' })).status).toBe(405);
    expect(
      (
        await fetch(`${baseUrl}/api/webhooks/td`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ amount: 10, currency: 'CAD', merchant: 'Test' }),
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await fetch(`${baseUrl}/api/webhooks/unknownbank`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ amount: 10 }),
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await fetch(`${baseUrl}/api/webhooks/td`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: '{not-json',
        })
      ).status,
    ).toBe(400);

    // Unexpected internal error returns 500 without leaking secret or stack trace
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(store, 'hasTransaction').mockImplementationOnce(() => {
      throw new Error(`boom ${token}`);
    });
    const errRes = await fetch(`${baseUrl}/api/webhooks/td`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source: 'apple_pay',
        amount: 9.99,
        currency: 'CAD',
        merchant: 'Crash Test',
        receivedAt: '2026-12-24T12:00:00Z',
      }),
    });
    expect(errRes.status).toBe(500);
    const errText = await errRes.text();
    expect(errText).toBe('{"error":"Internal server error"}');
    expect(errText).not.toContain(token);
  });

  it('deduplicates parallel duplicate webhook bursts without double-inserting or double-appending', async () => {
    const appended: EnrichedTransaction[] = [];
    const ledger: ExpenseLedger = {
      serviceAccountEmail: 'bot@example.iam.gserviceaccount.com',
      initializeSheet: async (id) => ({
        spreadsheetId: id,
        title: 'Trip',
        url: `https://docs.google.com/spreadsheets/d/${id}/edit`,
        existingFingerprints: [],
      }),
      appendTransactions: async (_id, txs) => {
        await new Promise((r) => setTimeout(r, 15));
        appended.push(...txs);
        return txs.length;
      },
    };
    const { store, server, token } = createTestHarness(ledger);
    const baseUrl = await startServer(server);
    cleanups.push(async () => {
      await stopServer(server);
      store.close();
    });

    const payload = JSON.stringify({
      source: 'apple_pay',
      amount: 16.5,
      currency: 'CAD',
      merchant: 'Tim Hortons',
      receivedAt: '2026-12-24T12:00:00Z',
    });

    const responses = await Promise.all(
      Array.from({ length: 12 }, () =>
        fetch(`${baseUrl}/api/webhooks/td`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: payload,
        }),
      ),
    );
    expect(responses.every((r) => r.status === 200)).toBe(true);
    const bodies = (await Promise.all(responses.map((r) => r.json()))) as Array<{
      insertedCount: number;
    }>;
    const totalInserted = bodies.reduce((sum, b) => sum + b.insertedCount, 0);
    expect(totalInserted).toBe(1);
    expect(store.getTotalTransactionCount()).toBe(1);
    expect(appended).toHaveLength(1);
    expect(store.getUnsyncedCount()).toBe(0);
  });

  it('queues transactions in SQLite outbox during a transient Sheets outage and recovers without duplicates', async () => {
    let failSheets = true;
    const appended: EnrichedTransaction[] = [];
    const ledger: ExpenseLedger = {
      serviceAccountEmail: 'bot@example.iam.gserviceaccount.com',
      initializeSheet: async (id) => ({
        spreadsheetId: id,
        title: 'Trip',
        url: `https://docs.google.com/spreadsheets/d/${id}/edit`,
        existingFingerprints: [],
      }),
      appendTransactions: async (_id, txs) => {
        if (failSheets) {
          throw new Error('Google Sheets 503 Service Unavailable');
        }
        appended.push(...txs);
        return txs.length;
      },
    };
    const { store, ingestion, server, token } = createTestHarness(ledger);
    const baseUrl = await startServer(server);
    cleanups.push(async () => {
      await stopServer(server);
      store.close();
    });

    const first = await ingestion.ingestWebhook('aba', {
      amount: 12.5,
      currency: 'USD',
      merchant: 'Brown Coffee',
      receivedAt: '2026-12-24T09:00:00Z',
    });
    const second = await ingestion.ingestWebhook('td', {
      source: 'apple_pay',
      amount: 20,
      currency: 'CAD',
      merchant: 'Metro Grocery',
      receivedAt: '2026-12-24T10:00:00Z',
    });

    expect(first.insertedCount).toBe(1);
    expect(first.queuedOutboxCount).toBe(1);
    expect(first.outboxError).toContain('503');
    expect(second.insertedCount).toBe(1);
    expect(second.queuedOutboxCount).toBe(1);
    expect(store.getTotalTransactionCount()).toBe(2);
    expect(store.getUnsyncedCount()).toBe(2);
    expect(appended).toHaveLength(0);
    expect(store.getRecentTransactions(2).every((tx) => !tx.sheetSynced)).toBe(true);

    const healthDuringOutage = (await (
      await fetch(`${baseUrl}/health`, { headers: { Authorization: `Bearer ${token}` } })
    ).json()) as {
      unsyncedOutboxCount: number;
    };
    expect(healthDuringOutage.unsyncedOutboxCount).toBe(2);

    // Sheets recovers: flush delivers both queued rows once and clears outbox
    failSheets = false;
    const flush1 = await ingestion.flushOutbox();
    expect(flush1).toEqual({ flushedCount: 2, remainingCount: 0 });
    expect(appended).toHaveLength(2);
    expect(store.getRecentTransactions(2).every((tx) => tx.sheetSynced)).toBe(true);

    // Subsequent flush is a no-op with zero duplicate appends
    const flush2 = await ingestion.flushOutbox();
    expect(flush2).toEqual({ flushedCount: 0, remainingCount: 0 });
    expect(appended).toHaveLength(2);

    // Re-sending an already-queued-then-synced webhook skips cleanly
    const dupRes = await fetch(`${baseUrl}/api/webhooks/aba`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        amount: 12.5,
        currency: 'USD',
        merchant: 'Brown Coffee',
        receivedAt: '2026-12-24T09:00:00Z',
      }),
    });
    expect(((await dupRes.json()) as { insertedCount: number }).insertedCount).toBe(0);
    expect(appended).toHaveLength(2);
  });

  it('ingests a full batch of 200 events cleanly in one batched Sheets append under 1s', async () => {
    const appendCalls: number[] = [];
    const appended: EnrichedTransaction[] = [];
    const ledger: ExpenseLedger = {
      serviceAccountEmail: 'bot@example.iam.gserviceaccount.com',
      initializeSheet: async (id) => ({
        spreadsheetId: id,
        title: 'Trip',
        url: `https://docs.google.com/spreadsheets/d/${id}/edit`,
        existingFingerprints: [],
      }),
      appendTransactions: async (_id, txs) => {
        appendCalls.push(txs.length);
        appended.push(...txs);
        return txs.length;
      },
    };
    const { store, server, token } = createTestHarness(ledger);
    const baseUrl = await startServer(server);
    cleanups.push(async () => {
      await stopServer(server);
      store.close();
    });

    const events = Array.from({ length: MAX_BATCH_EVENTS }, (_, i) => ({
      bank: i % 2 === 0 ? 'aba' : 'td',
      amount: 1 + i * 0.25,
      currency: i % 2 === 0 ? 'USD' : 'CAD',
      merchant: `Merchant ${i}`,
      receivedAt: '2026-12-24T12:00:00Z',
    }));

    const start = performance.now();
    const res = await fetch(`${baseUrl}/api/webhooks/batch`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ events }),
    });
    const elapsedMs = performance.now() - start;

    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      ok: boolean;
      processedEvents: number;
      succeededEvents: number;
      failedEvents: number;
      insertedCount: number;
      queuedOutboxCount: number;
    };
    expect(json).toMatchObject({
      ok: true,
      processedEvents: 200,
      succeededEvents: 200,
      failedEvents: 0,
      insertedCount: 200,
      queuedOutboxCount: 0,
    });
    expect(appendCalls).toEqual([200]);
    expect(appended).toHaveLength(200);
    expect(store.getTotalTransactionCount()).toBe(200);
    expect(elapsedMs).toBeLessThan(1000);
  });

  it('prevents Plaid link nonce replay (401), enforces rate limits (429), encrypts tokens at rest, and strips BiDi overrides', async () => {
    const ledger: ExpenseLedger = {
      serviceAccountEmail: 'bot@example.iam.gserviceaccount.com',
      initializeSheet: async (id) => ({
        spreadsheetId: id,
        title: 'Trip',
        url: `https://docs.google.com/spreadsheets/d/${id}/edit`,
        existingFingerprints: [],
      }),
      appendTransactions: async (_id, txs) => txs.length,
    };
    const { store, server, token } = createTestHarness(ledger, 'secret-sec-token-1234567890', {
      webhookPerMinute: 2,
      plaidPerMinute: 2,
    });
    const baseUrl = await startServer(server);
    cleanups.push(async () => {
      await stopServer(server);
      store.close();
    });

    // 1. Plaid signed link nonce is single-use: second exchange returns 401
    const linkToken = createSignedLinkToken(token, 'plaid-link-td', 300);
    const firstExchange = await fetch(`${baseUrl}/api/plaid/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: linkToken, publicToken: 'public-ok-1' }),
    });
    expect(firstExchange.status).toBe(200);

    const replayExchange = await fetch(`${baseUrl}/api/plaid/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: linkToken, publicToken: 'public-ok-1' }),
    });
    expect(replayExchange.status).toBe(401);

    // 3rd request to /plaid/* exceeds plaidPerMinute (2) -> 429 with Retry-After
    const plaidLimited = await fetch(`${baseUrl}/plaid/link?token=${encodeURIComponent(linkToken)}`);
    expect(plaidLimited.status).toBe(429);
    expect(Number(plaidLimited.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);

    // 2. Webhook rate limiter returns 429 when exceeded
    const hookBody = JSON.stringify({ amount: 5, currency: 'CAD', merchant: 'RL', receivedAt: '2026-12-24T12:00:00Z' });
    const hookHeaders = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    expect((await fetch(`${baseUrl}/api/webhooks/td`, { method: 'POST', headers: hookHeaders, body: hookBody })).status).toBe(200);
    expect((await fetch(`${baseUrl}/api/webhooks/td`, { method: 'POST', headers: hookHeaders, body: hookBody })).status).toBe(200);
    const hookLimited = await fetch(`${baseUrl}/api/webhooks/td`, { method: 'POST', headers: hookHeaders, body: hookBody });
    expect(hookLimited.status).toBe(429);
    expect(Number(hookLimited.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);

    // 3. Plaid access_token is AES-256-GCM encrypted (enc:v1:...) in SQLite and decrypts transparently
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'expense-tracker-enc-'));
    const dbPath = path.join(tmpDir, 'enc.sqlite');
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const encStore = new TrackerStore(dbPath, token);
    encStore.savePlaidConnection({
      bank: 'td',
      itemId: 'item-enc',
      accessToken: 'access-sandbox-plaintext-secret',
      cursor: null,
      institutionName: 'TD Canada Trust',
      updatedAt: '2026-12-25T00:00:00Z',
    });
    expect(encStore.getPlaidConnection('td')?.accessToken).toBe('access-sandbox-plaintext-secret');
    encStore.close();

    const rawDb = new DatabaseSync(dbPath);
    const rawRow = rawDb.prepare('SELECT access_token FROM plaid_connections WHERE bank = ?').get('td') as {
      access_token: string;
    };
    rawDb.close();
    expect(rawRow.access_token.startsWith('enc:v1:')).toBe(true);
    expect(rawRow.access_token).not.toContain('access-sandbox-plaintext-secret');

    const unkeyedStore = new TrackerStore(dbPath);
    expect(() => unkeyedStore.getPlaidConnection('td')).toThrow();
    unkeyedStore.close();

    // 4. Unicode BiDi overrides are stripped while Khmer script and emoji stay intact
    expect(stripControlChars('\u202e\u200e\u2066ហាងកាហ្វេ ☕️🔥\u2069\u202c')).toBe('ហាងកាហ្វេ ☕️🔥');
    const bidiParsed = parseAbaWebhook({
      amount: 5000,
      currency: 'KHR',
      merchant: '\u202eហាងកាហ្វេ 🔥\u202c',
      receivedAt: '2026-12-25T05:00:00Z',
    });
    expect(bidiParsed[0]?.merchant).toBe('ហាងកាហ្វេ 🔥');
  });
});
