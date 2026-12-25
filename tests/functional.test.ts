import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { google } from 'googleapis';
import type { AccountBase, Transaction as PlaidTransaction } from 'plaid';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseAbaCsvText, parseAbaPdfText, parseAbaWebhook } from '../src/banks/aba/abaParser.js';
import { AbaBankStrategy } from '../src/banks/aba/abaStrategy.js';
import { BankStrategyFactory } from '../src/banks/factory.js';
import { buildTransactionFingerprint } from '../src/banks/fingerprint.js';
import type { BankStrategy } from '../src/banks/strategy.js';
import type { TdPlaidGateway } from '../src/banks/td/plaidClient.js';
import {
  parseTdCsvText,
  parseTdPdfText,
  parseTdPlaidTransactions,
  parseTdWebhook,
} from '../src/banks/td/tdParser.js';
import { TdBankStrategy } from '../src/banks/td/tdStrategy.js';
import { TrackerStore } from '../src/db/store.js';
import { FxConverter, type FxRateFetcher } from '../src/fx/converter.js';
import { IngestionService, SETTING_SHEET_ID } from '../src/pipeline/ingestionService.js';
import {
  GoogleSheetsLedger,
  SUMMARY_SHEET_NAME,
  TRANSACTIONS_SHEET_NAME,
  extractSpreadsheetId,
  transactionToSheetRow,
  type ExpenseLedger,
} from '../src/sheets/googleSheets.js';
import {
  SummaryService,
  formatDateInTimezone,
  isValidCalendarDate,
  isValidTimezone,
} from '../src/summary/summaryService.js';
import type { BankCode, EnrichedTransaction } from '../src/types/transaction.js';

class CountingFxFetcher implements FxRateFetcher {
  calls: Array<{ fromCurrency: string; date: string }> = [];

  async fetchRates(fromCurrency: string, date: string) {
    this.calls.push({ fromCurrency, date });
    const code = fromCurrency.toUpperCase();
    if (code === 'USD') return { usd: 1, cad: 1.4, rateDate: date };
    if (code === 'CAD') return { usd: 0.7143, cad: 1, rateDate: date };
    if (code === 'KHR') return { usd: 0.00025, cad: 0.00035, rateDate: date };
    return { usd: 1, cad: 1.4, rateDate: date };
  }
}

class MemoryLedger implements ExpenseLedger {
  readonly serviceAccountEmail = 'bot@example.iam.gserviceaccount.com';
  readonly appended: EnrichedTransaction[] = [];

  async initializeSheet(spreadsheetId: string) {
    return {
      spreadsheetId,
      title: 'Trip Sheet',
      url: `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`,
      existingFingerprints: [],
    };
  }

  async appendTransactions(_spreadsheetId: string, transactions: EnrichedTransaction[]) {
    this.appended.push(...transactions);
    return transactions.length;
  }
}

const unconfiguredPlaid: TdPlaidGateway = {
  isConfigured: () => false,
  createLinkToken: async () => 'link-sandbox',
  exchangePublicToken: async () => ({
    accessToken: 'access-sandbox',
    itemId: 'item-1',
    institutionName: 'TD Canada Trust',
  }),
  syncTransactions: async () => ({ added: [], modified: [], accounts: [], nextCursor: '' }),
};

const tempDirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Functional flows', () => {
  it('selects bank strategies via confidence scoring, filters pull banks, and accepts new strategies', () => {
    const store = new TrackerStore(':memory:');
    const aba = new AbaBankStrategy();
    const td = new TdBankStrategy(store, unconfiguredPlaid);
    const factory = new BankStrategyFactory([aba, td]);

    expect(factory.listCodes()).toEqual(['aba', 'td']);
    expect(factory.listPullStrategies()).toHaveLength(0);

    // Merchant text mentioning the other bank must not hijack document detection
    expect(
      factory.detectForDocument(
        'td_accountactivity.csv',
        'TD CANADA TRUST\n12/24/2026,ABA CAFE PHNOM PENH,12.50,,12.50',
      )?.bankCode,
    ).toBe('td');
    expect(
      factory.detectForDocument(
        'ABA_Statement_Dec2026.pdf',
        'ADVANCED BANK OF ASIA LIMITED\n24 Dec 2026 POS PURCHASE TD MART -5.00 100.00',
      )?.bankCode,
    ).toBe('aba');
    expect(factory.detectForDocument('unknown.csv', 'random notes')).toBeNull();

    // Linking TD with a configured Plaid gateway activates scheduled pull discovery
    const configuredPlaid: TdPlaidGateway = {
      ...unconfiguredPlaid,
      isConfigured: () => true,
    };
    factory.register(new TdBankStrategy(store, configuredPlaid));
    store.savePlaidConnection({
      bank: 'td',
      itemId: 'item-td',
      accessToken: 'tok-td',
      cursor: null,
      institutionName: 'TD Canada Trust',
      updatedAt: '2026-12-24T00:00:00Z',
    });
    expect(factory.listPullStrategies().map((s) => s.bankCode)).toEqual(['td']);

    // Factory stays open for extension with a 3rd strategy without modifying factory code
    const customStrategy: BankStrategy<unknown, BankCode> = {
      bankCode: 'wing' as BankCode,
      displayName: 'Wing Bank',
      defaultCurrency: 'USD',
      supportsScheduledPull: false,
      isPullConfigured: () => false,
      canHandleDocument: (name) => name.toLowerCase().includes('wing'),
      fetchRaw: async () => ({ bank: 'wing' as BankCode, source: 'csv_statement', data: {} }),
      parseToUniform: () => [],
    };
    factory.register(customStrategy);
    expect(factory.detectForDocument('wing_export.csv', '')?.displayName).toBe('Wing Bank');

    store.close();
  });

  it('parses ABA PDF, CSV, and iOS 27 webhooks including dual amounts and Khmer merchants', () => {
    const pdf = `
      ADVANCED BANK OF ASIA LIMITED
      Account Statement - Currency: USD
      24 Dec 2026 POS PURCHASE BROWN COFFEE
      PHNOM PENH -12.50 1,240.00
      24 Dec 2026 QR PAYMENT PASSAPP RIDE 15,000 KHR 1,236.25
      25 Dec 2026 VISA CARD PURCHASE AGODA HOTEL REFUND 45.00 1,281.25
    `;
    const pdfTxs = parseAbaPdfText(pdf);
    expect(pdfTxs).toHaveLength(3);
    expect(pdfTxs[0]).toMatchObject({
      bank: 'aba',
      date: '2026-12-24',
      merchant: 'BROWN COFFEE PHNOM PENH',
      category: 'Food & Dining',
      originalAmount: 12.5,
      originalCurrency: 'USD',
      direction: 'expense',
      source: 'pdf_statement',
    });
    expect(pdfTxs[1]).toMatchObject({
      merchant: 'PASSAPP RIDE',
      category: 'Transport',
      originalAmount: 15000,
      originalCurrency: 'KHR',
      direction: 'expense',
    });
    expect(pdfTxs[2]).toMatchObject({
      date: '2026-12-25',
      originalAmount: 45,
      originalCurrency: 'USD',
      direction: 'refund',
    });

    const csv = [
      'Date,Transaction Details,Money Out,Money In,Currency,Reference',
      '24/12/2026,"POS PURCHASE AEON MALL, PHNOM PENH",34.80,,USD,TRX1001',
      '25/12/2026,VISA REFUND AIRASIA,,89.00,USD,TRX1003',
    ].join('\n');
    const csvTxs = parseAbaCsvText(csv);
    expect(csvTxs).toHaveLength(2);
    expect(csvTxs[0]).toMatchObject({
      date: '2026-12-24',
      merchant: 'AEON MALL, PHNOM PENH',
      originalAmount: 34.8,
      originalCurrency: 'USD',
      direction: 'expense',
      externalId: 'TRX1001',
    });
    expect(csvTxs[1]).toMatchObject({
      date: '2026-12-25',
      originalAmount: 89,
      direction: 'refund',
      externalId: 'TRX1003',
    });

    // Dual-amount iOS 27 notification picks primary amount (CAD 14.00, not converted USD 10.12)
    const dualWebhook = parseAbaWebhook({
      title: 'ABA Mobile',
      subtitle: 'KHQR Payment',
      body: 'Paid CAD 14.00 (USD 10.12) at BROWN COFFEE with Visa *1234',
      receivedAt: '2026-12-24T08:30:00Z',
    });
    expect(dualWebhook).toHaveLength(1);
    expect(dualWebhook[0]).toMatchObject({
      bank: 'aba',
      date: '2026-12-24',
      merchant: 'BROWN COFFEE',
      cardLabel: 'ABA Visa *1234',
      originalAmount: 14,
      originalCurrency: 'CAD',
      source: 'push_webhook',
    });

    // Distinct Khmer Unicode merchants must not collapse onto identical fingerprints
    const khmerFpA = buildTransactionFingerprint({
      bank: 'aba',
      date: '2026-12-24',
      originalAmount: 5000,
      originalCurrency: 'KHR',
      direction: 'expense',
      merchant: 'ហាងកាហ្វេ',
    });
    const khmerFpB = buildTransactionFingerprint({
      bank: 'aba',
      date: '2026-12-24',
      originalAmount: 5000,
      originalCurrency: 'KHR',
      direction: 'expense',
      merchant: 'ផ្សារទំនើប',
    });
    expect(khmerFpA).not.toBe(khmerFpB);
  });

  it('parses TD Plaid sync, Apple Pay, MySpend, EasyWeb CSV, and Visa PDF statements', () => {
    const accounts = [
      { account_id: 'acc_td_1', name: 'TD Cash Back Visa', mask: '9988' },
    ] as unknown as AccountBase[];

    const plaidTxs = [
      {
        transaction_id: 'plaid_tx_1',
        account_id: 'acc_td_1',
        pending: false,
        name: 'STARBUCKS COFFEE #502',
        merchant_name: 'Starbucks',
        amount: 8.95,
        iso_currency_code: 'CAD',
        date: '2026-12-24',
        authorized_date: '2026-12-24',
        personal_finance_category: { primary: 'FOOD_AND_DRINK' },
      },
      // Modified copy of the same transaction_id should supersede the earlier version
      {
        transaction_id: 'plaid_tx_1',
        account_id: 'acc_td_1',
        pending: false,
        name: 'STARBUCKS COFFEE #502',
        merchant_name: 'Starbucks',
        amount: 9.45,
        iso_currency_code: 'CAD',
        date: '2026-12-25',
        authorized_date: '2026-12-24',
        personal_finance_category: { primary: 'FOOD_AND_DRINK' },
      },
      // Missing merchant_name falls back to name; foreign currency preserved
      {
        transaction_id: 'plaid_tx_2',
        account_id: 'acc_td_1',
        pending: false,
        name: 'TOKYO METRO SUICA',
        merchant_name: null,
        amount: 1500,
        iso_currency_code: 'JPY',
        date: '2026-12-24',
      },
    ] as unknown as PlaidTransaction[];

    const parsedPlaid = parseTdPlaidTransactions(plaidTxs, accounts);
    expect(parsedPlaid).toHaveLength(2);
    expect(parsedPlaid[0]).toMatchObject({
      bank: 'td',
      externalId: 'plaid_tx_1',
      cardLabel: 'TD Cash Back Visa *9988',
      merchant: 'Starbucks',
      category: 'Food & Dining',
      originalAmount: 9.45,
      originalCurrency: 'CAD',
      source: 'plaid_sync',
    });
    expect(parsedPlaid[1]).toMatchObject({
      externalId: 'plaid_tx_2',
      merchant: 'TOKYO METRO SUICA',
      originalAmount: 1500,
      originalCurrency: 'JPY',
    });

    const applePay = parseTdWebhook(
      {
        source: 'apple_pay',
        amount: 'CA$14.25',
        merchant: 'Shoppers Drug Mart',
        card: 'TD Visa *9988',
        receivedAt: '2026-12-24T15:00:00Z',
      },
      'apple_pay_webhook',
    );
    expect(applePay[0]).toMatchObject({
      cardLabel: 'TD Visa *9988',
      merchant: 'Shoppers Drug Mart',
      originalAmount: 14.25,
      originalCurrency: 'CAD',
      source: 'apple_pay_webhook',
    });

    const mySpend = parseTdWebhook(
      {
        title: 'TD MySpend',
        body: 'You spent $19.50 at TIM HORTONS on your TD Visa *9988.',
        receivedAt: '2026-12-24T16:10:00Z',
      },
      'push_webhook',
    );
    expect(mySpend[0]).toMatchObject({
      merchant: 'TIM HORTONS',
      originalAmount: 19.5,
      originalCurrency: 'CAD',
      cardLabel: 'TD Visa *9988',
    });

    const csv = [
      '12/24/2026,TIM HORTONS #1042 TORONTO ON,6.45,,120.45',
      '12/25/2026,UNIQLO EATON CENTRE,,19.99,-19.99',
    ].join('\n');
    const csvTxs = parseTdCsvText(csv);
    expect(csvTxs).toHaveLength(2);
    expect(csvTxs[0]).toMatchObject({ originalAmount: 6.45, direction: 'expense' });
    expect(csvTxs[1]).toMatchObject({ originalAmount: 19.99, direction: 'refund' });

    const pdf = `
      TD CANADA TRUST VISA STATEMENT JAN 2027
      DEC 24 DEC 25 TIM HORTONS TORONTO ON $7.25
      DEC 25 DEC 26 AIR CANADA BOOKING $420.00
    `;
    const pdfTxs = parseTdPdfText(pdf);
    expect(pdfTxs).toHaveLength(2);
    expect(pdfTxs[0]).toMatchObject({
      date: '2026-12-24',
      merchant: 'TIM HORTONS TORONTO ON',
      originalAmount: 7.25,
      originalCurrency: 'CAD',
    });
    expect(pdfTxs[1]).toMatchObject({
      date: '2026-12-25',
      category: 'Flights & Travel',
      originalAmount: 420,
    });
  });

  it('converts USD/CAD/KHR with SQLite FX caching and deduplicates repeat document ingestion', async () => {
    const store = new TrackerStore(':memory:');
    store.setSetting(SETTING_SHEET_ID, 'sheet_12345678901234567890');
    const fetcher = new CountingFxFetcher();
    const fx = new FxConverter(store, fetcher);
    const ledger = new MemoryLedger();
    const factory = new BankStrategyFactory([
      new AbaBankStrategy(),
      new TdBankStrategy(store, unconfiguredPlaid),
    ]);
    const ingestion = new IngestionService(factory, fx, store, ledger);

    const abaCsv = [
      'Date,Transaction Details,Money Out,Money In,Currency',
      '24/12/2026,POS PURCHASE BROWN COFFEE,10.00,,USD',
      '24/12/2026,QR PAYMENT PASSAPP,40000,,KHR',
      '24/12/2026,QR PAYMENT GRAB,20000,,KHR',
      '24/12/2026,VISA REFUND SHOP,,10.00,USD',
    ].join('\n');

    const first = await ingestion.ingestDocument({
      filename: 'ABA_Statement_Dec2026.csv',
      buffer: Buffer.from(abaCsv, 'utf8'),
    });
    expect(first.bank).toBe('aba');
    expect(first.insertedCount).toBe(4);
    expect(first.queuedOutboxCount).toBe(0);
    expect(fetcher.calls).toEqual([
      { fromCurrency: 'USD', date: '2026-12-24' },
      { fromCurrency: 'KHR', date: '2026-12-24' },
    ]);
    expect(ledger.appended[0]).toMatchObject({ amountUsd: 10, amountCad: 14, originalCurrency: 'USD' });
    expect(ledger.appended[1]).toMatchObject({ amountUsd: 10, amountCad: 14, originalCurrency: 'KHR' });
    expect(ledger.appended[2]).toMatchObject({ amountUsd: 5, amountCad: 7, originalCurrency: 'KHR' });
    expect(ledger.appended[3]).toMatchObject({ amountUsd: -10, amountCad: -14, direction: 'refund' });

    // A fresh FxConverter sharing the same SQLite store hits cached FX rates with zero fetches
    const fx2 = new FxConverter(store, fetcher);
    const cached = await fx2.convertToUsdAndCad(80000, 'KHR', '2026-12-24', 'expense');
    expect(cached).toMatchObject({ amountUsd: 20, amountCad: 28, fxRateDate: '2026-12-24' });
    expect(fetcher.calls).toHaveLength(2);

    // Re-uploading the same statement skips all duplicates
    const second = await ingestion.ingestDocument({
      filename: 'ABA_Statement_Dec2026.csv',
      buffer: Buffer.from(abaCsv, 'utf8'),
    });
    expect(second.insertedCount).toBe(0);
    expect(second.skippedDuplicateCount).toBe(4);
    expect(ledger.appended).toHaveLength(4);

    store.close();
  });

  it('initializes Google Sheets tabs/formulas, migrates legacy DBs, and flushes outbox', async () => {
    expect(
      extractSpreadsheetId(
        'https://docs.google.com/spreadsheets/d/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms/edit#gid=0',
      ),
    ).toBe('1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms');
    expect(extractSpreadsheetId('1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms')).toBe(
      '1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms',
    );
    expect(extractSpreadsheetId('not-a-valid-sheet')).toBeNull();

    const batchUpdate = vi.fn().mockResolvedValue({});
    const valuesUpdate = vi.fn().mockResolvedValue({});
    const valuesAppend = vi.fn().mockResolvedValue({});
    const valuesGet = vi.fn().mockImplementation(async ({ range }: { range: string }) => {
      if (range.endsWith('!O2:O')) return { data: { values: [['fp_existing_1'], ['fp_existing_2']] } };
      return { data: { values: [] } };
    });

    vi.spyOn(google, 'sheets').mockReturnValue({
      spreadsheets: {
        get: vi.fn().mockResolvedValue({
          data: { properties: { title: 'Trip Ledger' }, sheets: [] },
        }),
        batchUpdate,
        values: { get: valuesGet, update: valuesUpdate, append: valuesAppend },
      },
    } as never);

    const sheetLedger = new GoogleSheetsLedger({
      email: 'bot@example.iam.gserviceaccount.com',
      privateKey: 'test-key',
    });
    const init = await sheetLedger.initializeSheet('sheet_12345678901234567890');
    expect(init.title).toBe('Trip Ledger');
    expect(init.existingFingerprints).toEqual(['fp_existing_1', 'fp_existing_2']);
    expect(batchUpdate).toHaveBeenCalledTimes(1);
    const addedTitles = batchUpdate.mock.calls[0]![0].requestBody.requests.map(
      (r: { addSheet: { properties: { title: string } } }) => r.addSheet.properties.title,
    );
    expect(addedTitles).toEqual([TRANSACTIONS_SHEET_NAME, SUMMARY_SHEET_NAME]);
    expect(valuesUpdate).toHaveBeenCalledTimes(2);

    // Legacy DB without sheet_synced migrates existing rows as already synced (sheetSynced: true)
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'expense-tracker-migrate-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'legacy.sqlite');
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE transactions (
        fingerprint TEXT PRIMARY KEY,
        external_id TEXT,
        date TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        bank TEXT NOT NULL,
        card_label TEXT NOT NULL,
        merchant TEXT NOT NULL,
        category TEXT NOT NULL,
        original_amount REAL NOT NULL,
        original_currency TEXT NOT NULL,
        direction TEXT NOT NULL,
        amount_usd REAL NOT NULL,
        amount_cad REAL NOT NULL,
        fx_rate_date TEXT NOT NULL,
        source TEXT NOT NULL,
        notes TEXT,
        created_at TEXT NOT NULL
      );
      INSERT INTO transactions VALUES (
        'fp_legacy_1', NULL, '2026-12-23', '2026-12-23T12:00:00Z', 'aba', 'ABA Visa',
        'Legacy Cafe', 'Food & Dining', 5, 'USD', 'expense', 5, 7, '2026-12-23',
        'csv_statement', NULL, '2026-12-23T12:00:00Z'
      );
    `);
    legacy.close();

    const store = new TrackerStore(dbPath);
    expect(store.getRecentTransactions(5)[0]?.sheetSynced).toBe(true);
    expect(store.getUnsyncedCount()).toBe(0);

    // Newly queued outbox row flushes through GoogleSheetsLedger.appendTransactions
    store.setSetting(SETTING_SHEET_ID, 'sheet_12345678901234567890');
    const factory = new BankStrategyFactory([
      new AbaBankStrategy(),
      new TdBankStrategy(store, unconfiguredPlaid),
    ]);
    const ingestion = new IngestionService(
      factory,
      new FxConverter(store, new CountingFxFetcher()),
      store,
      sheetLedger,
    );
    const summary = await ingestion.ingestWebhook('aba', {
      amount: 10,
      currency: 'USD',
      merchant: 'Brown Coffee',
      receivedAt: '2026-12-24T09:00:00Z',
    });
    expect(summary.insertedCount).toBe(1);
    expect(summary.queuedOutboxCount).toBe(0);
    expect(store.getUnsyncedCount()).toBe(0);
    expect(valuesAppend).toHaveBeenCalledTimes(1);
    expect(valuesAppend.mock.calls[0]![0].valueInputOption).toBe('USER_ENTERED');
    expect(valuesAppend.mock.calls[0]![0].requestBody.values[0]).toEqual(
      transactionToSheetRow(summary.insertedTransactions[0]!),
    );

    store.close();
  });

  it('formats 8:00 PM daily summaries in USD and CAD across timezones', () => {
    expect(isValidTimezone('America/Toronto')).toBe(true);
    expect(isValidTimezone('Asia/Phnom_Penh')).toBe(true);
    expect(isValidTimezone('Mars/Olympus')).toBe(false);
    expect(isValidCalendarDate('2026-12-24')).toBe(true);
    expect(isValidCalendarDate('2026-02-30')).toBe(false);

    // Same UTC instant falls on Dec 24 in Toronto (EST, UTC-5) and Dec 25 in Phnom Penh (ICT, UTC+7)
    const instant = new Date('2026-12-24T22:30:00Z');
    expect(formatDateInTimezone(instant, 'America/Toronto')).toBe('2026-12-24');
    expect(formatDateInTimezone(instant, 'Asia/Phnom_Penh')).toBe('2026-12-25');

    const store = new TrackerStore(':memory:');
    store.insertTransaction(
      {
        fingerprint: 'fp_aba_1',
        date: '2026-12-24',
        occurredAt: '2026-12-24T09:00:00Z',
        bank: 'aba',
        cardLabel: 'ABA Visa',
        merchant: 'Brown Coffee',
        category: 'Food & Dining',
        originalAmount: 10,
        originalCurrency: 'USD',
        direction: 'expense',
        amountUsd: 10,
        amountCad: 14,
        fxRateDate: '2026-12-24',
        source: 'pdf_statement',
      },
      { sheetSynced: true },
    );
    store.insertTransaction(
      {
        fingerprint: 'fp_td_1',
        date: '2026-12-24',
        occurredAt: '2026-12-24T14:00:00Z',
        bank: 'td',
        cardLabel: 'TD Visa',
        merchant: 'Uber',
        category: 'Transport',
        originalAmount: 28,
        originalCurrency: 'CAD',
        direction: 'expense',
        amountUsd: 20,
        amountCad: 28,
        fxRateDate: '2026-12-24',
        source: 'plaid_sync',
      },
      { sheetSynced: true },
    );

    const summaryService = new SummaryService(store, 'America/Toronto');
    const summary = summaryService.buildDailySummary('2026-12-24');
    expect(summary.totalUsd).toBe(30);
    expect(summary.totalCad).toBe(42);
    expect(summary.byBank.ABA).toEqual({ count: 1, usd: 10, cad: 14 });
    expect(summary.byBank.TD).toEqual({ count: 1, usd: 20, cad: 28 });

    const text = summaryService.formatTelegramMessage(summary);
    expect(text).toContain('Daily Expense Summary (2026-12-24)');
    expect(text).toContain('Timezone: America/Toronto');
    expect(text).toContain('Total USD: $30.00 USD');
    expect(text).toContain('Total CAD: $42.00 CAD');
    expect(text).toContain('ABA: $10.00 USD / $14.00 CAD');
    expect(text).toContain('TD: $20.00 USD / $28.00 CAD');

    const row = transactionToSheetRow(summary.transactions[0]!);
    expect(row).toHaveLength(15);
    expect(row[2]).toBe('ABA');
    expect(row[8]).toBe(10);
    expect(row[9]).toBe(14);

    // Default in-app settings use Montreal (America/Montreal), 20:00, 120m and persist live edits
    const defaultSettings = new SummaryService(store);
    expect(defaultSettings.getActiveTimezone()).toBe('America/Montreal');
    expect(defaultSettings.getDailySummaryTime().normalized).toBe('20:00');
    expect(defaultSettings.getAutoSyncIntervalMinutes()).toBe(120);

    defaultSettings.setActiveTimezone('Asia/Phnom_Penh');
    defaultSettings.setDailySummaryTime('21:30');
    defaultSettings.setAutoSyncIntervalMinutes(60);
    expect(defaultSettings.getActiveTimezone()).toBe('Asia/Phnom_Penh');
    expect(defaultSettings.getDailySummaryTime()).toEqual({
      hour: 21,
      minute: 30,
      normalized: '21:30',
    });
    expect(defaultSettings.getAutoSyncIntervalMinutes()).toBe(60);

    store.close();
  });
});
