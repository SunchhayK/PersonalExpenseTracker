import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSignedLinkToken, verifySignedLinkToken } from '../src/auth/guard.js';
import { parseAbaToUniform } from '../src/banks/aba/abaParser.js';
import { AbaBankStrategy } from '../src/banks/aba/abaStrategy.js';
import { BankStrategyFactory } from '../src/banks/factory.js';
import { MAX_TRANSACTION_AMOUNT } from '../src/banks/parsers/normalize.js';
import type { TdPlaidGateway } from '../src/banks/td/plaidClient.js';
import { parseTdToUniform } from '../src/banks/td/tdParser.js';
import { TdBankStrategy } from '../src/banks/td/tdStrategy.js';
import { TrackerStore } from '../src/db/store.js';
import { FxConverter, type FxRateFetcher } from '../src/fx/converter.js';
import {
  createAppHttpServer,
  MAX_BATCH_EVENTS,
  MAX_BODY_BYTES,
} from '../src/http/server.js';
import { IngestionService, SETTING_SHEET_ID } from '../src/pipeline/ingestionService.js';
import { sanitizeSheetCell, transactionToSheetRow, type ExpenseLedger } from '../src/sheets/googleSheets.js';
import { formatDateInTimezone, isValidCalendarDate, SummaryService } from '../src/summary/summaryService.js';
import type { EnrichedTransaction } from '../src/types/transaction.js';

const TOKEN = 'boundary-test-api-token-0123456789';

const fxFetcher: FxRateFetcher = {
  async fetchRates(fromCurrency, date) {
    const code = fromCurrency.toUpperCase();
    if (code === 'USD') return { usd: 1, cad: 1.4, rateDate: date };
    if (code === 'CAD') return { usd: 0.72, cad: 1, rateDate: date };
    if (code === 'KHR') return { usd: 0.00025, cad: 0.00035, rateDate: date };
    throw new Error(`Unsupported currency: ${code}`);
  },
};

const stubPlaid: TdPlaidGateway = {
  isConfigured: () => true,
  createLinkToken: async () => 'link-sandbox-boundary',
  exchangePublicToken: async () => ({
    accessToken: 'access-boundary',
    itemId: 'item-boundary',
    institutionName: 'TD Canada Trust',
  }),
  syncTransactions: async () => ({ added: [], modified: [], accounts: [], nextCursor: 'c1' }),
};

function makeTx(overrides: Partial<EnrichedTransaction>): EnrichedTransaction {
  return {
    fingerprint: overrides.fingerprint ?? 'fp-default',
    date: overrides.date ?? '2026-12-24',
    occurredAt: overrides.occurredAt ?? '2026-12-24T12:00:00.000Z',
    bank: overrides.bank ?? 'td',
    cardLabel: overrides.cardLabel ?? 'TD Visa',
    merchant: overrides.merchant ?? 'Tim Hortons',
    category: overrides.category ?? 'Food & Dining',
    originalAmount: overrides.originalAmount ?? 10,
    originalCurrency: overrides.originalCurrency ?? 'CAD',
    direction: overrides.direction ?? 'expense',
    amountUsd: overrides.amountUsd ?? 7.2,
    amountCad: overrides.amountCad ?? 10,
    fxRateDate: overrides.fxRateDate ?? '2026-12-24',
    source: overrides.source ?? 'csv_statement',
    notes: overrides.notes,
    externalId: overrides.externalId,
  };
}

function rawPost(
  port: number,
  path: string,
  body: Buffer | string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: string }> {
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(payload.byteLength),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', (err) => {
      // Server sends 413 with Connection: close and may destroy the socket before write finishes.
      reject(err);
    });
    req.end(payload);
  });
}

describe('Boundary conditions', () => {
  const stores: TrackerStore[] = [];
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    vi.useRealTimers();
    while (closers.length > 0) {
      await closers.pop()!();
    }
    while (stores.length > 0) {
      stores.pop()!.close();
    }
  });

  function startTestServer() {
    const store = new TrackerStore(':memory:');
    stores.push(store);
    store.setSetting(SETTING_SHEET_ID, 'sheet_boundary_1234567890');
    const ledger: ExpenseLedger = {
      serviceAccountEmail: 'svc@example.iam.gserviceaccount.com',
      initializeSheet: async (id) => ({
        spreadsheetId: id,
        title: 'Boundary Sheet',
        url: `https://docs.google.com/spreadsheets/d/${id}/edit`,
        existingFingerprints: [],
      }),
      appendTransactions: async (_id, txs) => txs.length,
    };
    const factory = new BankStrategyFactory([
      new AbaBankStrategy(),
      new TdBankStrategy(store, stubPlaid),
    ]);
    const ingestion = new IngestionService(factory, new FxConverter(store, fxFetcher), store, ledger);
    const server = createAppHttpServer({
      apiAuthToken: TOKEN,
      allowedTelegramUserId: 1001,
      factory,
      ingestion,
      store,
      plaid: stubPlaid,
    });
    return new Promise<{ port: number; store: TrackerStore }>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        closers.push(() => new Promise<void>((done) => server.close(() => done())));
        resolve({ port: (server.address() as AddressInfo).port, store });
      });
    });
  }

  it('handles exact amount edges across parsers, FX rounding, and Sheets serialization', async () => {
    const store = new TrackerStore(':memory:');
    stores.push(store);
    const fx = new FxConverter(store, fxFetcher);

    // Rejected degenerate/invalid amounts in both ABA and TD webhooks
    for (const badAmount of [0, -0, NaN, Infinity, -Infinity, '0', '-0', 'NaN', 'Infinity', MAX_TRANSACTION_AMOUNT + 1]) {
      expect(
        parseAbaToUniform({ kind: 'webhook', payload: { amount: badAmount, merchant: 'Edge', date: '2026-12-24' } }),
      ).toEqual([]);
      expect(
        parseTdToUniform({
          kind: 'webhook',
          source: 'apple_pay_webhook',
          payload: { amount: badAmount, merchant: 'Edge', date: '2026-12-24' },
        }),
      ).toEqual([]);
    }

    // Accepted positive boundaries
    for (const goodAmount of [0.004, 0.005, 0.01, 999999999.99, MAX_TRANSACTION_AMOUNT]) {
      const aba = parseAbaToUniform({
        kind: 'webhook',
        payload: { amount: goodAmount, currency: 'USD', merchant: 'Edge', date: '2026-12-24' },
      });
      const td = parseTdToUniform({
        kind: 'webhook',
        source: 'apple_pay_webhook',
        payload: { amount: goodAmount, currency: 'CAD', merchant: 'Edge', date: '2026-12-24' },
      });
      expect(aba).toHaveLength(1);
      expect(aba[0]!.originalAmount).toBe(goodAmount);
      expect(Number.isFinite(aba[0]!.originalAmount)).toBe(true);
      expect(td).toHaveLength(1);
      expect(td[0]!.originalAmount).toBe(goodAmount);
    }

    // FX rounding boundaries and -0 normalization
    expect(await fx.convertToUsdAndCad(0, 'USD', '2026-12-24', 'expense')).toMatchObject({
      amountUsd: 0,
      amountCad: 0,
    });
    const zeroRefund = await fx.convertToUsdAndCad(0, 'USD', '2026-12-24', 'refund');
    expect(Object.is(zeroRefund.amountUsd, 0)).toBe(true);
    expect(Object.is(zeroRefund.amountCad, 0)).toBe(true);

    expect(await fx.convertToUsdAndCad(0.004, 'USD', '2026-12-24', 'expense')).toMatchObject({
      amountUsd: 0,
      amountCad: 0.01, // 0.004 * 1.4 = 0.0056 -> 0.01
    });
    expect(await fx.convertToUsdAndCad(0.005, 'USD', '2026-12-24', 'expense')).toMatchObject({
      amountUsd: 0.01,
      amountCad: 0.01,
    });
    expect(await fx.convertToUsdAndCad(0.01, 'USD', '2026-12-24', 'expense')).toMatchObject({
      amountUsd: 0.01,
      amountCad: 0.01,
    });
    expect(await fx.convertToUsdAndCad(999999999.99, 'USD', '2026-12-24', 'expense')).toMatchObject({
      amountUsd: 999999999.99,
      amountCad: 1399999999.99,
    });

    await expect(fx.convertToUsdAndCad(NaN, 'USD', '2026-12-24', 'expense')).rejects.toThrow();
    await expect(fx.convertToUsdAndCad(Infinity, 'USD', '2026-12-24', 'expense')).rejects.toThrow();
    await expect(fx.convertToUsdAndCad(-1, 'USD', '2026-12-24', 'expense')).rejects.toThrow();

    // Sheets refuses non-finite numeric amounts
    expect(() => transactionToSheetRow(makeTx({ amountUsd: NaN }))).toThrow();
    expect(() => transactionToSheetRow(makeTx({ amountCad: Infinity }))).toThrow();
    expect(() => transactionToSheetRow(makeTx({ originalAmount: -Infinity }))).toThrow();
    expect(sanitizeSheetCell('\n=CMD|calc')).toBe("'\n=CMD|calc");
  });

  it('does not truncate 3-decimal notification amounts into wrong 2-decimal purchases', () => {
    const res = parseAbaToUniform({
      kind: 'webhook',
      payload: {
        title: 'ABA Mobile',
        body: 'Paid $10.129 at BROWN COFFEE with Visa *1234',
        receivedAt: '2026-12-24T12:00:00Z',
      },
    });
    // Must not silently parse "$10.129" as "$10.12"
    expect(res).toEqual([]);
  });

  it('validates leap days, impossible calendar dates, and year rollovers across parsers and summary', () => {
    expect(isValidCalendarDate('2028-02-29')).toBe(true);
    expect(isValidCalendarDate('2026-02-29')).toBe(false);
    expect(isValidCalendarDate('2026-02-30')).toBe(false);
    expect(isValidCalendarDate('2026-13-01')).toBe(false);
    expect(isValidCalendarDate('2026-12-31')).toBe(true);
    expect(isValidCalendarDate('2027-01-01')).toBe(true);

    // Leap day accepted in ABA and TD
    expect(
      parseAbaToUniform({ kind: 'webhook', payload: { amount: 5, currency: 'USD', merchant: 'Leap', date: '2028-02-29' } })[0]?.date,
    ).toBe('2028-02-29');
    expect(
      parseTdToUniform({
        kind: 'webhook',
        source: 'apple_pay_webhook',
        payload: { amount: 5, currency: 'CAD', merchant: 'Leap', receivedAt: '2028-02-29T12:00:00Z' },
      })[0]?.date,
    ).toBe('2028-02-29');

    // Invalid dates rejected across webhook, CSV, and PDF (no V8 rollover to 2026-03-02)
    for (const badDate of ['2026-02-29', '2026-02-30', '2026-13-01', '2026-00-10', '2026-12-32']) {
      expect(
        parseAbaToUniform({ kind: 'webhook', payload: { amount: 5, merchant: 'Bad', date: badDate } }),
      ).toEqual([]);
      expect(
        parseAbaToUniform({ kind: 'webhook', payload: { amount: 5, merchant: 'Bad', receivedAt: `${badDate}T12:00:00Z` } }),
      ).toEqual([]);
      expect(
        parseAbaToUniform({ kind: 'csv_text', filename: 'aba.csv', text: `Date,Details,Money Out\n${badDate},Coffee,5.00` }),
      ).toEqual([]);
      expect(
        parseTdToUniform({
          kind: 'webhook',
          source: 'apple_pay_webhook',
          payload: { amount: 5, merchant: 'Bad', receivedAt: `${badDate}T12:00:00Z` },
        }),
      ).toEqual([]);
      expect(
        parseTdToUniform({ kind: 'csv_text', filename: 'td.csv', text: `${badDate},Coffee,5.00,,` }),
      ).toEqual([]);
    }

    // Year rollover Dec 31 -> Jan 1 on TD PDF statement
    const tdRolloverPdf = [
      'TD Canada Trust Statement - January 15, 2027',
      'DEC 31 DEC 31 AIRPORT COFFEE 9.50',
      'JAN 01 JAN 01 METRO TRANSIT 3.35',
    ].join('\n');
    const rolloverRows = parseTdToUniform({ kind: 'pdf_text', filename: 'td_jan2027.pdf', text: tdRolloverPdf });
    expect(rolloverRows.map((r) => r.date)).toEqual(['2026-12-31', '2027-01-01']);

    // Local timezone rollover in webhook timestamp: 2026-12-31 23:30 EST is still 2026-12-31 locally, UTC is 2027-01-01
    const tzCheck = parseTdToUniform({
      kind: 'webhook',
      source: 'apple_pay_webhook',
      payload: { amount: 12, currency: 'CAD', merchant: 'NYE Dinner', receivedAt: '2026-12-31T23:30:00-05:00' },
    });
    expect(tzCheck).toHaveLength(1);
    expect(tzCheck[0]!.date).toBe('2027-01-01');
  });

  it('enforces exact reconciliation window boundaries: +/-3 days and < 0.005 amount delta', () => {
    const store = new TrackerStore(':memory:');
    stores.push(store);

    store.insertTransaction(
      makeTx({
        fingerprint: 'wh-base',
        bank: 'td',
        date: '2026-12-24',
        originalAmount: 10.0,
        originalCurrency: 'CAD',
        source: 'apple_pay_webhook',
      }),
    );

    // 4 days apart -> no match
    expect(
      store.findReconcilableWebhookMatch(
        makeTx({ fingerprint: 'p-4d', date: '2026-12-28', originalAmount: 10.0, source: 'plaid_sync' }),
      ),
    ).toBeNull();
    expect(
      store.findReconcilableWebhookMatch(
        makeTx({ fingerprint: 'p-4d-minus', date: '2026-12-20', originalAmount: 10.0, source: 'plaid_sync' }),
      ),
    ).toBeNull();
    // Exact 3-day airline posting lag -> match
    expect(
      store.findReconcilableWebhookMatch(
        makeTx({ fingerprint: 'p-3d-plus', date: '2026-12-27', originalAmount: 10.0, source: 'plaid_sync' }),
      ),
    ).toBe('wh-base');
    expect(
      store.findReconcilableWebhookMatch(
        makeTx({ fingerprint: 'p-3d-minus', date: '2026-12-21', originalAmount: 10.0, source: 'plaid_sync' }),
      ),
    ).toBe('wh-base');

    // Amount delta boundaries: 0.004 matches, 0.005 and 0.01 do not
    expect(
      store.findReconcilableWebhookMatch(
        makeTx({ fingerprint: 'p-d004', date: '2026-12-24', originalAmount: 10.004, source: 'plaid_sync' }),
      ),
    ).toBe('wh-base');
    expect(
      store.findReconcilableWebhookMatch(
        makeTx({ fingerprint: 'p-d005', date: '2026-12-24', originalAmount: 10.005, source: 'plaid_sync' }),
      ),
    ).toBeNull();
    expect(
      store.findReconcilableWebhookMatch(
        makeTx({ fingerprint: 'p-d01', date: '2026-12-24', originalAmount: 10.01, source: 'plaid_sync' }),
      ),
    ).toBeNull();

    // Year rollover across Dec 30 -> Jan 2 (3 days matches) vs Jan 3 (4 days does not)
    store.insertTransaction(
      makeTx({
        fingerprint: 'wh-nye',
        bank: 'aba',
        date: '2026-12-30',
        originalAmount: 25.0,
        originalCurrency: 'USD',
        source: 'push_webhook',
      }),
    );
    expect(
      store.findReconcilableWebhookMatch(
        makeTx({
          fingerprint: 's-jan2',
          bank: 'aba',
          date: '2027-01-02',
          originalAmount: 25.0,
          originalCurrency: 'USD',
          source: 'pdf_statement',
        }),
      ),
    ).toBe('wh-nye');
    expect(
      store.findReconcilableWebhookMatch(
        makeTx({
          fingerprint: 's-jan3',
          bank: 'aba',
          date: '2027-01-03',
          originalAmount: 25.0,
          originalCurrency: 'USD',
          source: 'pdf_statement',
        }),
      ),
    ).toBeNull();
  });

  it('enforces exact HTTP payload byte limit (MAX_BODY_BYTES vs MAX_BODY_BYTES + 1)', async () => {
    const { port } = await startTestServer();
    const base = JSON.stringify({
      amount: 10,
      currency: 'CAD',
      merchant: 'PayloadEdge',
      receivedAt: '2026-12-24T12:00:00Z',
      notes: '',
    });
    const exactPadding = MAX_BODY_BYTES - Buffer.byteLength(base, 'utf8');
    expect(exactPadding).toBeGreaterThan(0);

    const exactBody = `${base}${' '.repeat(exactPadding)}`;
    expect(Buffer.byteLength(exactBody, 'utf8')).toBe(MAX_BODY_BYTES);
    const okRes = await rawPost(port, '/api/webhooks/td', exactBody, {
      Authorization: `Bearer ${TOKEN}`,
    });
    expect(okRes.status).toBe(200);

    const overBody = `${exactBody} `;
    expect(Buffer.byteLength(overBody, 'utf8')).toBe(MAX_BODY_BYTES + 1);
    const tooLargeRes = await rawPost(port, '/api/webhooks/td', overBody, {
      Authorization: `Bearer ${TOKEN}`,
    });
    expect(tooLargeRes.status).toBe(413);
    expect(JSON.parse(tooLargeRes.body)).toEqual({ error: 'Request payload too large' });

    // Chunked transfer with spoofed small omitted Content-Length also hits 413
    const chunkedStatus = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path: '/api/webhooks/td',
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${TOKEN}`,
            'Transfer-Encoding': 'chunked',
          },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode ?? 0));
        },
      );
      req.on('error', () => resolve(413));
      const chunk = Buffer.alloc(64 * 1024, 0x20);
      req.write('{"merchant":"x","notes":"');
      req.write(chunk);
      req.write(chunk);
      req.write(chunk);
      req.write(chunk);
      req.end('"}');
    });
    expect(chunkedStatus).toBe(413);
  });

  it('enforces exact batch size limits: empty, MAX_BATCH_EVENTS, and MAX_BATCH_EVENTS + 1', async () => {
    const { port } = await startTestServer();
    const url = `http://127.0.0.1:${port}/api/webhooks/batch`;
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` };

    const emptyRes = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ events: [] }) });
    expect(emptyRes.status).toBe(200);
    expect(await emptyRes.json()).toMatchObject({
      ok: true,
      processedEvents: 0,
      succeededEvents: 0,
      failedEvents: 0,
      insertedCount: 0,
      results: [],
    });

    const makeEvents = (count: number) =>
      Array.from({ length: count }, (_, i) => ({
        bank: i % 2 === 0 ? 'aba' : 'td',
        amount: 1 + (i % 50) * 0.01,
        currency: i % 2 === 0 ? 'USD' : 'CAD',
        merchant: `M${i}`,
        receivedAt: '2026-12-24T12:00:00Z',
      }));

    const exactRes = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ events: makeEvents(MAX_BATCH_EVENTS) }),
    });
    expect(exactRes.status).toBe(200);
    expect(await exactRes.json()).toMatchObject({
      ok: true,
      processedEvents: MAX_BATCH_EVENTS,
      succeededEvents: MAX_BATCH_EVENTS,
      failedEvents: 0,
    });

    const overRes = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ events: makeEvents(MAX_BATCH_EVENTS + 1) }),
    });
    expect(overRes.status).toBe(400);
    expect((await overRes.json()) as { error: string }).toMatchObject({
      error: expect.stringContaining(String(MAX_BATCH_EVENTS)),
    });
  });

  it('computes exact America/Toronto DST and year-rollover calendar dates', () => {
    const store = new TrackerStore(':memory:');
    stores.push(store);
    const summaryService = new SummaryService(store, 'America/Toronto');

    // Spring forward 2026-03-08 (EST UTC-5 -> EDT UTC-4 at 07:00Z)
    expect(formatDateInTimezone(new Date('2026-03-08T04:59:59Z'), 'America/Toronto')).toBe('2026-03-07');
    expect(formatDateInTimezone(new Date('2026-03-08T05:00:00Z'), 'America/Toronto')).toBe('2026-03-08');
    expect(formatDateInTimezone(new Date('2026-03-09T03:59:59Z'), 'America/Toronto')).toBe('2026-03-08');
    expect(formatDateInTimezone(new Date('2026-03-09T04:00:00Z'), 'America/Toronto')).toBe('2026-03-09');

    // Fall back 2026-11-01 (EDT UTC-4 -> EST UTC-5 at 06:00Z)
    expect(formatDateInTimezone(new Date('2026-11-01T03:59:59Z'), 'America/Toronto')).toBe('2026-10-31');
    expect(formatDateInTimezone(new Date('2026-11-01T04:00:00Z'), 'America/Toronto')).toBe('2026-11-01');
    expect(formatDateInTimezone(new Date('2026-11-02T04:59:59Z'), 'America/Toronto')).toBe('2026-11-01');
    expect(formatDateInTimezone(new Date('2026-11-02T05:00:00Z'), 'America/Toronto')).toBe('2026-11-02');

    // Year rollover in America/Toronto
    expect(formatDateInTimezone(new Date('2027-01-01T04:59:59Z'), 'America/Toronto')).toBe('2026-12-31');
    expect(formatDateInTimezone(new Date('2027-01-01T05:00:00Z'), 'America/Toronto')).toBe('2027-01-01');

    // SummaryService resolves dateOverride verbatim without shifting
    expect(summaryService.buildDailySummary('2026-03-08').date).toBe('2026-03-08');
  });

  it('enforces exact signed link token expiry boundary (now + 1 valid, now expired)', () => {
    vi.useFakeTimers();
    const baseMs = Date.UTC(2026, 11, 24, 15, 0, 0, 0);
    vi.setSystemTime(baseMs);

    const token = createSignedLinkToken(TOKEN, 'plaid-link-td', 10);
    expect(verifySignedLinkToken(token, TOKEN, 'plaid-link-td')).toBe(true);

    // 1 second before expiry -> still valid
    vi.setSystemTime(baseMs + 9_999);
    expect(verifySignedLinkToken(token, TOKEN, 'plaid-link-td')).toBe(true);

    // Exact expiry second (expiresAt === now) -> expired
    vi.setSystemTime(baseMs + 10_000);
    expect(verifySignedLinkToken(token, TOKEN, 'plaid-link-td')).toBe(false);

    // Rejects malformed expiry strings, wrong purpose, empty secret
    expect(verifySignedLinkToken('plaid-link-td.1e20.abcd.deadbeef', TOKEN, 'plaid-link-td')).toBe(false);
    expect(verifySignedLinkToken(token, '', 'plaid-link-td')).toBe(false);
    vi.setSystemTime(baseMs);
    expect(verifySignedLinkToken(token, TOKEN, 'other-purpose')).toBe(false);
  });
});
