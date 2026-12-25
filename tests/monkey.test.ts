import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createSignedLinkToken } from '../src/auth/guard.js';
import { parseAbaToUniform } from '../src/banks/aba/abaParser.js';
import { AbaBankStrategy } from '../src/banks/aba/abaStrategy.js';
import { BankStrategyFactory } from '../src/banks/factory.js';
import { parseCsvRows } from '../src/banks/parsers/csv.js';
import type { TdPlaidGateway } from '../src/banks/td/plaidClient.js';
import { parseTdToUniform } from '../src/banks/td/tdParser.js';
import { TdBankStrategy } from '../src/banks/td/tdStrategy.js';
import { TrackerStore } from '../src/db/store.js';
import { FxConverter, type FxRateFetcher } from '../src/fx/converter.js';
import { createAppHttpServer } from '../src/http/server.js';
import { IngestionService, SETTING_SHEET_ID } from '../src/pipeline/ingestionService.js';
import { sanitizeSheetCell, type ExpenseLedger } from '../src/sheets/googleSheets.js';
import type { EnrichedTransaction } from '../src/types/transaction.js';

const SECRET_TOKEN = 'monkey-secret-bearer-token-9876543210';
const PLAID_SECRET_MARKER = 'plaid-secret-do-not-leak-xyz';

/** Deterministic PRNG (Mulberry32) so every fuzz failure reproduces 100%. */
function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)]!;
}

const HOSTILE_STRINGS = [
  '',
  '   ',
  '\u0000\u0007\u0008\u000b\u000c\u001f\u007f',
  'ហាងកាហ្វេប្រោន ១២.៥០ ៛',
  '🔥💳☕️🇹🇭🇯🇵',
  '\u202eEVIL_RTL_MERCHANT\u202c',
  '__proto__',
  'constructor',
  'prototype',
  "'; DROP TABLE transactions; --",
  "' OR '1'='1",
  "=CMD|' /C calc'!A0",
  '+1+1',
  '-1+1',
  '@SUM(1+1)',
  '\t=HYPERLINK("http://evil.example")',
  '\r=IMPORTXML("http://evil.example","/")',
  '\n=CMD|calc',
  'A'.repeat(3000),
  '"unclosed,quote,"field',
  '2026-02-30',
  '2026-13-01',
  'NaN',
  'Infinity',
  '1e309',
  'ZZZ',
  'FOOBAR',
  '</script><script>alert(1)</script>',
] as const;

const HOSTILE_VALUES: unknown[] = [
  ...HOSTILE_STRINGS,
  null,
  undefined,
  true,
  false,
  0,
  -0,
  -1,
  0.004,
  12.34,
  1e20,
  NaN,
  Infinity,
  -Infinity,
  [],
  [1, 'x'],
  {},
  { nested: { deep: true } },
];

function makeDeeplyNestedJson(depth: number): string {
  return `${'{"a":'.repeat(depth)}1${'}'.repeat(depth)}`;
}

function makeHostileObject(rng: () => number, depth = 0): Record<string, unknown> {
  const keys = [
    'amount',
    'currency',
    'merchant',
    'date',
    'receivedAt',
    'title',
    'subtitle',
    'body',
    'message',
    'text',
    'card',
    'source',
    'bank',
    'direction',
    'notes',
    'externalId',
    'token',
    'publicToken',
    'events',
    '__proto__',
    'constructor',
    'prototype',
  ];
  const obj: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  const count = 1 + Math.floor(rng() * 6);
  for (let i = 0; i < count; i += 1) {
    const key = pick(rng, keys);
    if (depth < 2 && rng() < 0.15) {
      obj[key] = makeHostileObject(rng, depth + 1);
    } else {
      obj[key] = pick(rng, HOSTILE_VALUES);
    }
  }
  return obj;
}

const fxFetcher: FxRateFetcher = {
  async fetchRates(fromCurrency, date) {
    const code = fromCurrency.toUpperCase();
    if (code === 'USD') return { usd: 1, cad: 1.4, rateDate: date };
    if (code === 'CAD') return { usd: 0.72, cad: 1, rateDate: date };
    if (code === 'KHR') return { usd: 0.00025, cad: 0.00035, rateDate: date };
    if (code === 'EUR') return { usd: 1.1, cad: 1.54, rateDate: date };
    if (code === 'GBP') return { usd: 1.25, cad: 1.75, rateDate: date };
    if (code === 'JPY') return { usd: 0.0067, cad: 0.0094, rateDate: date };
    throw new Error(`FX lookup failed for ${code}`);
  },
};

const stubPlaid: TdPlaidGateway = {
  isConfigured: () => true,
  createLinkToken: async () => '</script><script>alert(1)</script>',
  exchangePublicToken: async (publicToken) => {
    if (publicToken.includes('explode')) {
      throw new Error(`Plaid failure with ${PLAID_SECRET_MARKER}`);
    }
    return {
      accessToken: 'access-monkey',
      itemId: 'item-monkey',
      institutionName: 'TD Canada Trust',
    };
  },
  syncTransactions: async () => ({ added: [], modified: [], accounts: [], nextCursor: 'c1' }),
};

function assertValidUniform(txs: ReturnType<typeof parseAbaToUniform>): void {
  for (const tx of txs) {
    expect(Number.isFinite(tx.originalAmount)).toBe(true);
    expect(tx.originalAmount).toBeGreaterThan(0);
    expect(tx.merchant.length).toBeGreaterThan(0);
    expect(tx.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(tx.originalCurrency).toMatch(/^[A-Z]{3}$/);
    expect(['expense', 'refund']).toContain(tx.direction);
  }
}

describe('Deterministic seeded monkey/fuzz tests', () => {
  const stores: TrackerStore[] = [];
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      await closers.pop()!();
    }
    while (stores.length > 0) {
      stores.pop()!.close();
    }
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('fuzzes parseAbaToUniform, parseTdToUniform, and parseCsvRows with zero crashes or invalid output', () => {
    const rng = createRng(0x5eed2026);
    const start = Date.now();

    for (let i = 0; i < 200; i += 1) {
      const payload = makeHostileObject(rng);
      const rawText = [
        pick(rng, HOSTILE_STRINGS),
        pick(rng, HOSTILE_STRINGS),
        pick(rng, HOSTILE_STRINGS),
      ].join(pick(rng, [',', '\n', '\r\n', ' ']));

      const csvRows = parseCsvRows(rawText);
      expect(Array.isArray(csvRows)).toBe(true);

      const abaResults = [
        ...parseAbaToUniform({ kind: 'webhook', payload }, pick(rng, HOSTILE_STRINGS) as string),
        ...parseAbaToUniform({ kind: 'csv_text', filename: 'fuzz.csv', text: rawText }),
        ...parseAbaToUniform({ kind: 'pdf_text', filename: 'fuzz.pdf', text: rawText }),
      ];
      assertValidUniform(abaResults);

      const tdResults = [
        ...parseTdToUniform(
          { kind: 'webhook', source: 'push_webhook', payload },
          pick(rng, HOSTILE_STRINGS) as string,
        ),
        ...parseTdToUniform({ kind: 'csv_text', filename: 'fuzz.csv', text: rawText }),
        ...parseTdToUniform({ kind: 'pdf_text', filename: 'fuzz.pdf', text: rawText }),
        ...parseTdToUniform({
          kind: 'plaid_sync',
          accounts: [],
          transactions: [payload as never],
        }),
      ];
      assertValidUniform(tdResults);
    }

    // ReDoS sanity guard: long hostile PDF/notification lines complete quickly
    const longNoAmount = `2026-12-24 ${'A'.repeat(2000)} ${'123 '.repeat(200)}`;
    assertValidUniform(parseAbaToUniform({ kind: 'pdf_text', filename: 'long.pdf', text: longNoAmount }));
    assertValidUniform(parseTdToUniform({ kind: 'pdf_text', filename: 'long.pdf', text: longNoAmount }));
    assertValidUniform(
      parseAbaToUniform({
        kind: 'webhook',
        payload: { body: `Paid $10.00 at ${'a'.repeat(1500)}` },
      }),
    );

    expect(Date.now() - start).toBeLessThan(2000);
  });

  it('fuzzes live HTTP endpoints with malformed JSON, hostile payloads, injections, and checks SQLite + secret safety', async () => {
    const rng = createRng(0xbeef1337);
    const store = new TrackerStore(':memory:');
    stores.push(store);
    store.setSetting(SETTING_SHEET_ID, 'sheet_monkey_1234567890');
    const sheetRows: EnrichedTransaction[] = [];

    const ledger: ExpenseLedger = {
      serviceAccountEmail: 'svc@example.iam.gserviceaccount.com',
      initializeSheet: async (id) => ({
        spreadsheetId: id,
        title: 'Monkey Sheet',
        url: `https://docs.google.com/spreadsheets/d/${id}/edit`,
        existingFingerprints: [],
      }),
      appendTransactions: async (_id, txs) => {
        sheetRows.push(...txs);
        return txs.length;
      },
    };
    const factory = new BankStrategyFactory([
      new AbaBankStrategy(),
      new TdBankStrategy(store, stubPlaid),
    ]);
    const ingestion = new IngestionService(factory, new FxConverter(store, fxFetcher), store, ledger);
    const server = createAppHttpServer({
      apiAuthToken: SECRET_TOKEN,
      allowedTelegramUserId: 777,
      factory,
      ingestion,
      store,
      plaid: stubPlaid,
      rateLimit: false,
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    closers.push(() => new Promise<void>((done) => server.close(() => done())));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const authHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${SECRET_TOKEN}` };

    const assertSafeResponse = (status: number, body: string, allow500 = false) => {
      if (!allow500) {
        expect(status, `Unexpected 5xx on bad input: ${body}`).toBeLessThan(500);
      }
      expect(body).not.toContain(SECRET_TOKEN);
      expect(body).not.toContain(PLAID_SECRET_MARKER);
      expect(body).not.toMatch(/\bat\s+\S+\s+\([^)]+:\d+:\d+\)/);
      expect(body).not.toContain('SQLITE_ERROR');
    };

    // Malformed JSON, wrong JSON root types, deeply nested objects, prototype pollution
    const badRawBodies = [
      '{',
      'not json',
      'null',
      'true',
      '42',
      '"hello"',
      '[]',
      '{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}},"amount":5,"currency":"USD","merchant":"Proto"}',
      makeDeeplyNestedJson(400),
      makeDeeplyNestedJson(2500),
      Buffer.from([0xff, 0xfe, 0x00, 0x01, 0x80]).toString('latin1'),
    ];
    for (const rawBody of badRawBodies) {
      const r1 = await fetch(`${baseUrl}/api/webhooks/aba`, { method: 'POST', headers: authHeaders, body: rawBody });
      assertSafeResponse(r1.status, await r1.text());
      const r2 = await fetch(`${baseUrl}/api/webhooks/batch`, { method: 'POST', headers: authHeaders, body: rawBody });
      assertSafeResponse(r2.status, await r2.text());
      const r3 = await fetch(`${baseUrl}/api/plaid/exchange`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: rawBody,
      });
      assertSafeResponse(r3.status, await r3.text());
    }

    // Explicit invalid ISO currency must reject with HTTP 400 (never 500)
    const badCurrencyRes = await fetch(`${baseUrl}/api/webhooks/aba`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ amount: 10, currency: 'ZZZ', merchant: 'BadCcy', receivedAt: '2026-12-24T12:00:00Z' }),
    });
    const badCurrencyBody = await badCurrencyRes.text();
    assertSafeResponse(badCurrencyRes.status, badCurrencyBody);
    expect(badCurrencyRes.status).toBe(400);

    // Random seeded webhook fuzz (50 requests)
    for (let i = 0; i < 50; i += 1) {
      const payload = makeHostileObject(rng);
      const bank = pick(rng, ['aba', 'td', 'unknown', '__proto__']);
      const res = await fetch(`${baseUrl}/api/webhooks/${encodeURIComponent(bank)}`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify(payload),
      });
      assertSafeResponse(res.status, await res.text());
    }

    // Hostile batch events including SQL injection, formula payloads, Khmer, emoji, wrong types
    const batchRes = await fetch(`${baseUrl}/api/webhooks/batch`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        events: [
          null,
          42,
          'str',
          [],
          { bank: 'constructor', amount: 1 },
          { bank: 'aba', amount: 11.25, currency: 'USD', merchant: "=CMD|' /C calc'!A0", receivedAt: '2026-12-24T12:00:00Z' },
          { bank: 'aba', amount: 12.25, currency: 'USD', merchant: '+1+1', receivedAt: '2026-12-24T12:01:00Z' },
          { bank: 'td', amount: 13.25, currency: 'CAD', merchant: '@SUM(A1:A2)', receivedAt: '2026-12-24T12:02:00Z' },
          { bank: 'td', amount: 14.25, currency: 'CAD', merchant: "'; DROP TABLE transactions; --", receivedAt: '2026-12-24T12:03:00Z' },
          { bank: 'aba', amount: 40000, currency: 'KHR', merchant: 'ហាងកាហ្វេ 🔥', receivedAt: '2026-12-24T12:04:00Z' },
        ],
      }),
    });
    assertSafeResponse(batchRes.status, await batchRes.text());
    expect(batchRes.status).toBe(200);

    // /plaid/link XSS escaping check + /api/plaid/exchange hostile error leak check
    const validLinkToken = createSignedLinkToken(SECRET_TOKEN, 'plaid-link-td', 60);
    const linkRes = await fetch(`${baseUrl}/plaid/link?token=${encodeURIComponent(validLinkToken)}`);
    const linkHtml = await linkRes.text();
    expect(linkRes.status).toBe(200);
    expect(linkHtml).not.toContain('</script><script>alert(1)</script>');
    expect(linkHtml).toContain('\\u003c/script>');

    const badExchange = await fetch(`${baseUrl}/api/plaid/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: validLinkToken, publicToken: 'explode-me' }),
    });
    const exchangeBody = await badExchange.text();
    assertSafeResponse(badExchange.status, exchangeBody, true);
    expect(badExchange.status).toBe(500);

    // Verify formula neutralization on stored formula-like merchants when serialized
    for (const row of sheetRows) {
      if (/^[ \t\r]*[=+\-@\t\r]/.test(row.merchant)) {
        expect(sanitizeSheetCell(row.merchant).startsWith("'")).toBe(true);
      }
    }

    // Verify SQLite integrity after all hostile inputs and SQL injection payloads
    expect(store.ping()).toBe(true);
    expect(store.getTotalTransactionCount()).toBeGreaterThanOrEqual(5);
    const health = await fetch(`${baseUrl}/health`, {
      headers: { Authorization: `Bearer ${SECRET_TOKEN}` },
    });
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ status: 'ok', db: 'ok' });
  });
});
