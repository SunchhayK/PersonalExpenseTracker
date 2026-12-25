import type { AccountBase, Transaction as PlaidTransaction } from 'plaid';
import { describe, expect, it } from 'vitest';
import { parseAbaCsvText, parseAbaPdfText, parseAbaWebhook } from '../src/banks/aba/abaParser.js';
import { AbaBankStrategy } from '../src/banks/aba/abaStrategy.js';
import { BankStrategyFactory } from '../src/banks/factory.js';
import type { TdPlaidGateway } from '../src/banks/td/plaidClient.js';
import {
  parseTdCsvText,
  parseTdPdfText,
  parseTdPlaidTransactions,
  parseTdWebhook,
} from '../src/banks/td/tdParser.js';
import { TdBankStrategy } from '../src/banks/td/tdStrategy.js';
import { parseAmountAndOptionalCurrency } from '../src/bot/telegramBot.js';
import { TrackerStore } from '../src/db/store.js';
import { FxConverter, UnsupportedCurrencyError, type FxRateFetcher } from '../src/fx/converter.js';
import { IngestionService, SETTING_SHEET_ID, SETTING_TIMEZONE } from '../src/pipeline/ingestionService.js';
import type { ExpenseLedger } from '../src/sheets/googleSheets.js';
import type { EnrichedTransaction } from '../src/types/transaction.js';

class StubFxFetcher implements FxRateFetcher {
  async fetchRates(fromCurrency: string, date: string) {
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

describe('Pinned regressions', () => {
  it('does not let a KHR row, FX footnote, or currency-named merchant misclassify USD rows on an ABA statement', () => {
    const statement = `
      ADVANCED BANK OF ASIA LIMITED
      Exchange rate: 1 USD = 4,050 KHR
      Account Statement - Currency: USD
      24 Dec 2026 POS PURCHASE BROWN COFFEE -12.50 1,240.00
      24 Dec 2026 QR PAYMENT PASSAPP RIDE 15,000 KHR 1,236.25
      24 Dec 2026 POS PURCHASE EUR SHOP PHNOM PENH -20.00 1,216.25
    `;

    const txs = parseAbaPdfText(statement);
    expect(txs).toHaveLength(3);
    expect(txs[0]).toMatchObject({ originalAmount: 12.5, originalCurrency: 'USD' });
    expect(txs[1]).toMatchObject({ originalAmount: 15000, originalCurrency: 'KHR' });
    expect(txs[2]).toMatchObject({ merchant: 'EUR SHOP PHNOM PENH', originalAmount: 20, originalCurrency: 'USD' });
  });

  it('reconciles a real-time phone tap with next-day posted TD Plaid sync and CSV without double-counting', async () => {
    const store = new TrackerStore(':memory:');
    store.setSetting(SETTING_SHEET_ID, 'sheet_12345678901234567890');
    store.savePlaidConnection({
      bank: 'td',
      itemId: 'item-td',
      accessToken: 'tok-td',
      cursor: null,
      institutionName: 'TD Canada Trust',
      updatedAt: '2026-12-24T00:00:00Z',
    });

    const plaidBatch = {
      added: [
        {
          transaction_id: 'plaid_tim_1',
          account_id: 'acc_td_1',
          pending: false,
          name: 'TIM HORTONS #1042 TORONTO ON',
          merchant_name: 'Tim Hortons',
          amount: 14,
          iso_currency_code: 'CAD',
          date: '2026-12-25',
          authorized_date: '2026-12-25',
          personal_finance_category: { primary: 'FOOD_AND_DRINK' },
        },
      ] as unknown as PlaidTransaction[],
      modified: [] as PlaidTransaction[],
      accounts: [
        { account_id: 'acc_td_1', name: 'TD Cash Back Visa', mask: '9988' },
      ] as unknown as AccountBase[],
      nextCursor: 'cursor_1',
    };

    const plaid: TdPlaidGateway = {
      isConfigured: () => true,
      createLinkToken: async () => 'link',
      exchangePublicToken: async () => ({
        accessToken: 'tok-td',
        itemId: 'item-td',
        institutionName: 'TD Canada Trust',
      }),
      syncTransactions: async () => plaidBatch,
    };

    const ledger = new MemoryLedger();
    const factory = new BankStrategyFactory([
      new AbaBankStrategy(),
      new TdBankStrategy(store, plaid),
    ]);
    const ingestion = new IngestionService(factory, new FxConverter(store, new StubFxFetcher()), store, ledger);

    // 1. Real-time Apple Pay tap arrives Dec 24
    const tap = await ingestion.ingestWebhook('td', {
      source: 'apple_pay',
      amount: 14,
      currency: 'CAD',
      merchant: 'Tim Hortons',
      receivedAt: '2026-12-24T13:15:00Z',
    });
    expect(tap.insertedCount).toBe(1);
    expect(ledger.appended).toHaveLength(1);

    // 2. Posted TD Plaid sync arrives Dec 25 -> reconciled, never double-counted
    const syncRes = await ingestion.ingestWithStrategy('td', { kind: 'pull' });
    expect(syncRes.insertedCount).toBe(0);
    expect(syncRes.reconciledCount).toBe(1);
    expect(ledger.appended).toHaveLength(1);
    expect(store.getTotalTransactionCount()).toBe(1);

    // 3. Re-running the same Plaid sync skips as duplicate via externalId
    const syncAgain = await ingestion.ingestWithStrategy('td', { kind: 'pull' });
    expect(syncAgain.insertedCount).toBe(0);
    expect(syncAgain.reconciledCount).toBe(0);
    expect(syncAgain.skippedDuplicateCount).toBe(1);
    expect(ledger.appended).toHaveLength(1);

    // 4. Separate Apple Pay tap reconciles with next-day TD CSV statement too
    await ingestion.ingestWebhook('td', {
      source: 'apple_pay',
      amount: 22.5,
      currency: 'CAD',
      merchant: 'Shoppers',
      receivedAt: '2026-12-24T18:00:00Z',
    });
    const csvRes = await ingestion.ingestDocument({
      filename: 'td_accountactivity.csv',
      buffer: Buffer.from('12/25/2026,SHOPPERS DRUG MART #088,22.50,,22.50\n', 'utf8'),
    });
    expect(csvRes.insertedCount).toBe(0);
    expect(csvRes.reconciledCount).toBe(1);
    expect(ledger.appended).toHaveLength(2);

    // 5. Re-uploading the already-reconciled CSV a second time must insert 0 rows (no 2x double-count)
    const csvAgain = await ingestion.ingestDocument({
      filename: 'td_accountactivity.csv',
      buffer: Buffer.from('12/25/2026,SHOPPERS DRUG MART #088,22.50,,22.50\n', 'utf8'),
    });
    expect(csvAgain.insertedCount).toBe(0);
    expect(csvAgain.reconciledCount).toBe(0);
    expect(csvAgain.skippedDuplicateCount).toBe(1);
    expect(ledger.appended).toHaveLength(2);
    expect(store.getTotalTransactionCount()).toBe(2);

    store.close();
  });

  it('stamps Montreal 9:00 PM EST webhooks on the local date and throws UnsupportedCurrencyError on explicit ZZZ', async () => {
    const store = new TrackerStore(':memory:');
    store.setSetting(SETTING_SHEET_ID, 'sheet_12345678901234567890');
    store.setSetting(SETTING_TIMEZONE, 'America/Montreal');
    const ledger = new MemoryLedger();
    const factory = new BankStrategyFactory([
      new AbaBankStrategy(),
      new TdBankStrategy(store, unconfiguredPlaid),
    ]);
    const ingestion = new IngestionService(factory, new FxConverter(store, new StubFxFetcher()), store, ledger);

    const res = await ingestion.ingestWebhook('td', {
      source: 'apple_pay',
      amount: 45,
      currency: 'CAD',
      merchant: 'La Banquise',
      receivedAt: '2027-01-01T02:00:00Z', // 2026-12-31 21:00 EST in America/Montreal
    });
    expect(res.insertedCount).toBe(1);
    expect(res.insertedTransactions[0]?.date).toBe('2026-12-31');

    expect(() =>
      parseAbaWebhook({ amount: 10, currency: 'ZZZ', merchant: 'Bad', receivedAt: '2027-01-01T02:00:00Z' }),
    ).toThrow(UnsupportedCurrencyError);
    expect(() =>
      parseTdWebhook(
        { amount: 10, currency: 'ZZZ', merchant: 'Bad', receivedAt: '2027-01-01T02:00:00Z' },
        'apple_pay_webhook',
      ),
    ).toThrow(UnsupportedCurrencyError);

    store.close();
  });

  it('excludes TD bill payments and ABA salary, income, OTP, and declined alerts while keeping real refunds', () => {
    const tdCsv = [
      '12/24/2026,PAYMENT - THANK YOU,,144.55,0.00',
      '12/24/2026,E-TRANSFER RECEIVED,,50.00,0.00',
      '12/24/2026,AUTOPAY PAYMENT,,200.00,0.00',
    ].join('\n');
    expect(parseTdCsvText(tdCsv)).toHaveLength(0);

    const tdPdf = `
      TD CANADA TRUST VISA STATEMENT 2026
      DEC 26 DEC 27 PAYMENT - THANK YOU -$427.25
      DEC 26 DEC 27 TD VISA PAYMENT -$100.00
    `;
    expect(parseTdPdfText(tdPdf)).toHaveLength(0);

    const tdPlaid = [
      {
        transaction_id: 'plaid_tx_pending',
        account_id: 'acc_td_1',
        pending: true,
        name: 'PENDING CAFE',
        amount: 5,
        iso_currency_code: 'CAD',
        date: '2026-12-24',
      },
      {
        transaction_id: 'plaid_tx_pay',
        account_id: 'acc_td_1',
        pending: false,
        name: 'TD VISA PAYMENT - THANK YOU',
        merchant_name: 'TD',
        amount: -200,
        iso_currency_code: 'CAD',
        date: '2026-12-24',
        personal_finance_category: { primary: 'LOAN_PAYMENTS' },
      },
    ] as unknown as PlaidTransaction[];
    expect(parseTdPlaidTransactions(tdPlaid, [])).toHaveLength(0);

    expect(
      parseTdWebhook(
        { title: 'TD', body: 'Your verification code is 884211', receivedAt: '2026-12-24T10:00:00Z' },
        'push_webhook',
      ),
    ).toHaveLength(0);

    expect(
      parseAbaPdfText(
        `ADVANCED BANK OF ASIA LIMITED
        24 Dec 2026 FUNDS RECEIVED FROM SALARY DEPOSIT +2,500.00 3,736.25`,
      ),
    ).toHaveLength(0);
    expect(
      parseAbaCsvText(
        'Date,Transaction Details,Money Out,Money In,Currency\n24/12/2026,FUNDS RECEIVED FROM FRIEND,,100.00,USD',
      ),
    ).toHaveLength(0);
    expect(
      parseAbaWebhook({
        title: 'ABA Mobile',
        message: 'Your OTP verification code is 492011',
        receivedAt: '2026-12-24T08:31:00Z',
      }),
    ).toHaveLength(0);
    expect(
      parseAbaWebhook({
        title: 'ABA Mobile',
        message: 'Salary deposit of $2,500.00 credited to your account',
        receivedAt: '2026-12-24T08:32:00Z',
      }),
    ).toHaveLength(0);
    expect(
      parseAbaWebhook({
        title: 'ABA Mobile',
        message: 'Transaction declined for $15.00 at BROWN COFFEE',
        receivedAt: '2026-12-24T08:33:00Z',
      }),
    ).toHaveLength(0);

    // Genuine refund wording mentioning "received" must stay classified as refund
    const refund = parseAbaWebhook({
      title: 'ABA Mobile',
      message: 'Refund received of $18.00 from AGODA',
      receivedAt: '2026-12-24T08:34:00Z',
    });
    expect(refund).toHaveLength(1);
    expect(refund[0]).toMatchObject({ direction: 'refund', originalAmount: 18, originalCurrency: 'USD' });
  });

  it('seeds fingerprints from a re-attached Google Sheet and skips already-logged rows', async () => {
    const csv = [
      'Date,Transaction Details,Money Out,Money In,Currency,Reference',
      '24/12/2026,POS PURCHASE BROWN COFFEE,10.00,,USD,REF1',
      '24/12/2026,POS PURCHASE AEON MALL,25.00,,USD,REF2',
    ].join('\n');
    const existingRows = parseAbaCsvText(csv);
    expect(existingRows).toHaveLength(2);

    // Fresh SQLite DB re-attaches a populated Google Sheet containing REF1's fingerprint
    const store = new TrackerStore(':memory:');
    store.setSetting(SETTING_SHEET_ID, 'sheet_12345678901234567890');
    store.seedSheetFingerprints([existingRows[0]!.fingerprint]);

    const ledger = new MemoryLedger();
    const factory = new BankStrategyFactory([
      new AbaBankStrategy(),
      new TdBankStrategy(store, unconfiguredPlaid),
    ]);
    const ingestion = new IngestionService(factory, new FxConverter(store, new StubFxFetcher()), store, ledger);

    const res = await ingestion.ingestDocument({
      filename: 'ABA_Statement.csv',
      buffer: Buffer.from(csv, 'utf8'),
    });
    expect(res.parsedCount).toBe(2);
    expect(res.skippedDuplicateCount).toBe(1);
    expect(res.insertedCount).toBe(1);
    expect(ledger.appended).toHaveLength(1);
    expect(ledger.appended[0]?.externalId).toBe('REF2');

    store.close();
  });

  it('parses human budget amounts with commas, $, currency prefixes/suffixes, and k shorthand', () => {
    expect(parseAmountAndOptionalCurrency('12000')).toEqual({ amount: 12000, currency: undefined });
    expect(parseAmountAndOptionalCurrency('12,000')).toEqual({ amount: 12000, currency: undefined });
    expect(parseAmountAndOptionalCurrency('12 000')).toEqual({ amount: 12000, currency: undefined });
    expect(parseAmountAndOptionalCurrency('$12,000')).toEqual({ amount: 12000, currency: undefined });
    expect(parseAmountAndOptionalCurrency('$12000 CAD')).toEqual({ amount: 12000, currency: 'CAD' });
    expect(parseAmountAndOptionalCurrency('CA$12,000.50')).toEqual({ amount: 12000.5, currency: 'CAD' });
    expect(parseAmountAndOptionalCurrency('US$1,800')).toEqual({ amount: 1800, currency: 'USD' });
    expect(parseAmountAndOptionalCurrency('12000CAD')).toEqual({ amount: 12000, currency: 'CAD' });
    expect(parseAmountAndOptionalCurrency('12k CAD')).toEqual({ amount: 12000, currency: 'CAD' });
    expect(parseAmountAndOptionalCurrency('12.5k')).toEqual({ amount: 12500, currency: undefined });
    expect(parseAmountAndOptionalCurrency('0')).toBeNull();
    expect(parseAmountAndOptionalCurrency('-500')).toBeNull();
    expect(parseAmountAndOptionalCurrency('USD 100 CAD')).toBeNull();
    expect(parseAmountAndOptionalCurrency('12.345')).toBeNull();
  });

  it('mirrors deleted and edited rows from Google Sheets back to SQLite while preserving unsynced outbox rows', async () => {
    const store = new TrackerStore(':memory:');
    store.setSetting(SETTING_SHEET_ID, 'sheet_12345678901234567890');

    const sheetRows: EnrichedTransaction[] = [];
    const ledger: ExpenseLedger = {
      serviceAccountEmail: 'bot@example.iam.gserviceaccount.com',
      async initializeSheet(spreadsheetId) {
        return {
          spreadsheetId,
          title: 'Trip Sheet',
          url: `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`,
          existingFingerprints: [],
        };
      },
      async appendTransactions(_id, txs) {
        sheetRows.push(...txs);
        return txs.length;
      },
      async readTransactions() {
        return sheetRows.map((tx) => ({
          fingerprint: tx.fingerprint,
          date: tx.date,
          occurredAt: tx.occurredAt,
          bank: tx.bank,
          cardLabel: tx.cardLabel,
          merchant: tx.merchant,
          category: tx.category,
          originalAmount: tx.originalAmount,
          originalCurrency: tx.originalCurrency,
          amountUsd: tx.amountUsd,
          amountCad: tx.amountCad,
          direction: tx.direction,
          source: tx.source,
          fxRateDate: tx.fxRateDate,
          notes: tx.notes,
        }));
      },
    };

    const factory = new BankStrategyFactory([
      new AbaBankStrategy(),
      new TdBankStrategy(store, unconfiguredPlaid),
    ]);
    const ingestion = new IngestionService(factory, new FxConverter(store, new StubFxFetcher()), store, ledger);

    await ingestion.ingestWebhook('td', {
      source: 'apple_pay',
      amount: 10,
      currency: 'CAD',
      merchant: 'Test Coffee',
      receivedAt: '2026-12-25T15:00:00Z',
    });
    await ingestion.ingestWebhook('td', {
      source: 'apple_pay',
      amount: 25,
      currency: 'CAD',
      merchant: 'Real Lunch',
      receivedAt: '2026-12-25T16:00:00Z',
    });
    // Also queue one unsynced outbox row (not yet written to Sheets)
    store.insertTransaction(
      {
        fingerprint: 'unsynced-outbox-row',
        date: '2026-12-25',
        occurredAt: '2026-12-25T17:00:00Z',
        bank: 'aba',
        cardLabel: 'ABA Visa',
        merchant: 'Queued Taxi',
        category: 'Transport',
        originalAmount: 5,
        originalCurrency: 'USD',
        direction: 'expense',
        amountUsd: 5,
        amountCad: 7,
        fxRateDate: '2026-12-25',
        source: 'push_webhook',
      },
      { sheetSynced: false },
    );

    expect(store.getTotalTransactionCount()).toBe(3);

    // User deletes "Test Coffee" from Google Sheets and edits "Real Lunch" amount to 30 CAD
    sheetRows.splice(0, 1);
    sheetRows[0] = {
      ...sheetRows[0]!,
      merchant: 'Real Lunch Updated',
      originalAmount: 30,
      amountCad: 30,
      amountUsd: 21.43,
    };

    const mirror = await ingestion.syncFromSheet();
    expect(mirror).toEqual({ deletedCount: 1, updatedCount: 1 });

    // Local SQLite reflects deletion + edit, while keeping the unsynced outbox row intact
    expect(store.getTotalTransactionCount()).toBe(2);
    const remaining = store.getTransactionsByDate('2026-12-25');
    expect(remaining.map((r) => r.merchant)).toEqual(['Real Lunch Updated', 'Queued Taxi']);
    expect(remaining[0]!.amountCad).toBe(30);

    store.close();
  });
});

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
