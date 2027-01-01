import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createSignedLinkToken } from '../src/auth/guard.js';
import { AbaBankStrategy } from '../src/banks/aba/abaStrategy.js';
import { BankStrategyFactory } from '../src/banks/factory.js';
import type { TdPlaidGateway } from '../src/banks/td/plaidClient.js';
import { TdBankStrategy } from '../src/banks/td/tdStrategy.js';
import {
  buildTransactionAlertKeyboard,
  formatSingleTransactionAlert,
} from '../src/bot/telegramBot.js';
import { BudgetService } from '../src/budget/budgetService.js';
import { TrackerStore } from '../src/db/store.js';
import { FxConverter, type FxRateFetcher } from '../src/fx/converter.js';
import { createAppHttpServer } from '../src/http/server.js';
import { IngestionService, SETTING_SHEET_ID, SETTING_SHEET_TITLE } from '../src/pipeline/ingestionService.js';
import type { ExpenseLedger, SheetTransactionRow } from '../src/sheets/googleSheets.js';
import { SummaryService } from '../src/summary/summaryService.js';
import type { EnrichedTransaction } from '../src/types/transaction.js';

const API_TOKEN = 'dashboard-test-token-1234567890abcd';

describe('Dashboard webpage, API, and transaction exclusion controls', () => {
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

  async function bootApp() {
    store = new TrackerStore(':memory:');
    store.setSetting(SETTING_SHEET_ID, 'sheet_dash_test_1234567890');
    store.setSetting(SETTING_SHEET_TITLE, 'CAD Expense Tracker');

    let sheetRows: EnrichedTransaction[] = [];
    const notifications: Array<{ text: string; txCount: number }> = [];

    const ledger: ExpenseLedger = {
      serviceAccountEmail: 'bot@example.iam.gserviceaccount.com',
      initializeSheet: async (id) => ({
        spreadsheetId: id,
        title: 'CAD Expense Tracker',
        url: `https://docs.google.com/spreadsheets/d/${id}/edit`,
        existingFingerprints: sheetRows.map((r) => r.fingerprint),
      }),
      appendTransactions: async (_id, txs) => {
        sheetRows.push(...txs);
        return txs.length;
      },
      readTransactions: async (): Promise<SheetTransactionRow[]> =>
        sheetRows.map((r) => ({
          fingerprint: r.fingerprint,
          date: r.date,
          occurredAt: r.occurredAt,
          bank: r.bank,
          cardLabel: r.cardLabel,
          merchant: r.merchant,
          category: r.category,
          originalAmount: r.originalAmount,
          originalCurrency: r.originalCurrency,
          amountUsd: r.amountUsd,
          amountCad: r.amountCad,
          direction: r.direction,
          source: r.source,
          fxRateDate: r.fxRateDate,
          notes: r.notes,
        })),
      rewriteTransactions: async (_id, txs) => {
        sheetRows = [...txs];
        return txs.length;
      },
    };

    const fx: FxRateFetcher = {
      async fetchRates(fromCurrency, date) {
        if (fromCurrency === 'CAD') return { usd: 0.7, cad: 1, rateDate: date };
        return { usd: 1, cad: 1.43, rateDate: date };
      },
    };

    const plaid: TdPlaidGateway = {
      isConfigured: () => false,
      createLinkToken: async () => 'link',
      exchangePublicToken: async () => ({
        accessToken: 'acc',
        itemId: 'item',
        institutionName: 'TD',
      }),
      syncTransactions: async () => ({ accounts: [], added: [], modified: [], nextCursor: '' }),
    };

    const factory = new BankStrategyFactory([
      new AbaBankStrategy(),
      new TdBankStrategy(store, plaid),
    ]);
    const ingestion = new IngestionService(factory, new FxConverter(store, fx), store, ledger);
    const summaryService = new SummaryService(store);
    const budgetService = new BudgetService(store, summaryService);
    budgetService.replaceConfig({
      currency: 'CAD',
      totalLimit: 12700,
      monthlyLimit: 1400,
      startDate: '2026-12-23',
      endDate: '2027-06-15',
      fixedBills: [
        { name: 'Rent', amount: 500 },
        { name: 'Transport', amount: 110 },
        { name: 'SIM Card', amount: 40 },
      ],
    });

    const server = createAppHttpServer({
      apiAuthToken: API_TOKEN,
      allowedTelegramUserId: 12345,
      factory,
      ingestion,
      store,
      plaid,
      summaryService,
      budgetService,
      notifyUser: async (text, opts) => {
        notifications.push({ text, txCount: opts?.transactions?.length ?? 0 });
      },
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    closeServer = () => new Promise<void>((resolve) => server.close(() => resolve()));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    return {
      baseUrl,
      store,
      ingestion,
      summaryService,
      budgetService,
      getSheetRows: () => sheetRows,
      notifications,
    };
  }

  it('excludes ignored duplicates from summaries, budgets, and Google Sheets while preventing re-insertion', async () => {
    const { baseUrl, store: db, ingestion, summaryService, budgetService, getSheetRows, notifications } =
      await bootApp();

    // 1. Webhook logs a real charge and a duplicate 3DS alert
    const res1 = await fetch(`${baseUrl}/api/webhooks/aba`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${API_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        amount: 23.7,
        currency: 'USD',
        merchant: 'Chrono OPUS',
        date: '2026-12-29',
      }),
    });
    expect(res1.status).toBe(200);

    const res2 = await fetch(`${baseUrl}/api/webhooks/aba`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${API_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        amount: 23.82,
        currency: 'USD',
        merchant: 'Chrono OPUS Auth',
        date: '2026-12-29',
      }),
    });
    expect(res2.status).toBe(200);
    expect(notifications).toHaveLength(2);
    expect(notifications[0]?.txCount).toBe(1);
    expect(notifications[0]?.text).toContain('Status: Counted');
    expect(getSheetRows()).toHaveLength(2);

    const all = db.getAllTransactions();
    const dupTx = all.find((t) => t.merchant === 'Chrono OPUS Auth')!;
    expect(dupTx).toBeDefined();

    // Verify Telegram alert keyboard helpers flip cleanly on exclusion
    const kbActive = buildTransactionAlertKeyboard([dupTx])!.inline_keyboard;
    expect(kbActive[0]?.[0]?.text).toBe('Ignore (duplicate)');
    expect((kbActive[0]?.[0] as { callback_data?: string }).callback_data).toBe(`tx_excl:${dupTx.fingerprint}`);

    // 2. Mark duplicate as ignored via Dashboard PATCH endpoint
    const patchRes = await fetch(`${baseUrl}/api/dashboard/transactions/${dupTx.fingerprint}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${API_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ isExcluded: true }),
    });
    expect(patchRes.status).toBe(200);

    // Excluded row removed from Google Sheet, excluded from Summary and Budget, still in SQLite
    expect(getSheetRows()).toHaveLength(1);
    expect(db.getTotalTransactionCount()).toBe(1);
    expect(db.getExcludedTransactionCount()).toBe(1);

    const daily = summaryService.buildDailySummary('2026-12-29');
    expect(daily.transactionCount).toBe(1);
    expect(daily.excludedCount).toBe(1);
    expect(daily.totalUsd).toBe(23.7);

    const forecast = budgetService.getForecast('2026-12-29');
    expect(forecast.total?.actualSpent).toBe(33.89); // 23.7 * 1.43 = 33.89 CAD

    // 3. Mirror from Sheet must NOT delete locally excluded rows
    const mirror = await ingestion.syncFromSheet();
    expect(mirror.deletedCount).toBe(0);
    expect(db.getTransactionByFingerprint(dupTx.fingerprint)?.isExcluded).toBe(true);

    // 4. Re-sending the exact same duplicate webhook must be skipped (not re-inserted!)
    const replayRes = await fetch(`${baseUrl}/api/webhooks/aba`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${API_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        amount: 23.82,
        currency: 'USD',
        merchant: 'Chrono OPUS Auth',
        date: '2026-12-29',
      }),
    });
    const replayJson = (await replayRes.json()) as { insertedCount: number; skippedDuplicateCount: number };
    expect(replayJson.insertedCount).toBe(0);
    expect(replayJson.skippedDuplicateCount).toBe(1);

    // Verify ignored alert text & flipped button
    const ignoredTx = db.getTransactionByFingerprint(dupTx.fingerprint)!;
    expect(formatSingleTransactionAlert(ignoredTx)).toContain('[IGNORED]');
    const kbIgnored = buildTransactionAlertKeyboard([ignoredTx])!.inline_keyboard;
    expect(kbIgnored[0]?.[0]?.text).toBe('Count again');

    // 5. Restoring Counted puts it right back into Sheet and totals
    const restoreRes = await fetch(`${baseUrl}/api/dashboard/transactions/${dupTx.fingerprint}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${API_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ isExcluded: false }),
    });
    expect(restoreRes.status).toBe(200);
    expect(getSheetRows()).toHaveLength(2);
    expect(summaryService.buildDailySummary('2026-12-29').transactionCount).toBe(2);
  });

  it('serves the dashboard webpage safely and supports signed token auth, budget editing, and manual CRUD', async () => {
    const { baseUrl, getSheetRows } = await bootApp();

    // Unauthenticated API access rejected
    const unauth = await fetch(`${baseUrl}/api/dashboard/state`);
    expect(unauth.status).toBe(401);

    // Wrong-purpose signed token rejected
    const wrongPurposeToken = createSignedLinkToken(API_TOKEN, 'shortcuts-setup', 600);
    const wrongRes = await fetch(`${baseUrl}/api/dashboard/state`, {
      headers: { 'x-dashboard-token': wrongPurposeToken },
    });
    expect(wrongRes.status).toBe(401);

    // Valid signed dashboard link renders HTML without leaking API_AUTH_TOKEN
    const dashToken = createSignedLinkToken(API_TOKEN, 'dashboard', 3600);
    const pageRes = await fetch(`${baseUrl}/dashboard?token=${encodeURIComponent(dashToken)}`);
    expect(pageRes.status).toBe(200);
    expect(pageRes.headers.get('content-security-policy')).toContain("default-src 'none'");
    const html = await pageRes.text();
    expect(html).toContain('Montreal Expense Ledger');
    expect(html).not.toContain(API_TOKEN);

    // Authenticated state via signed token
    const stateRes = await fetch(`${baseUrl}/api/dashboard/state`, {
      headers: { 'x-dashboard-token': dashToken },
    });
    expect(stateRes.status).toBe(200);
    const stateJson = (await stateRes.json()) as {
      sheetTitle: string;
      budget: { config: { totalLimit: number; monthlyLimit: number }; categoryTargets: Record<string, number> };
      transactions: unknown[];
    };
    expect(stateJson.sheetTitle).toBe('CAD Expense Tracker');
    expect(stateJson.budget.config.totalLimit).toBe(12700);
    expect(stateJson.budget.config.monthlyLimit).toBe(1400);
    expect(stateJson.budget.categoryTargets.Groceries).toBe(360);

    // Add manual expense via dashboard API
    const createRes = await fetch(`${baseUrl}/api/dashboard/transactions`, {
      method: 'POST',
      headers: {
        'x-dashboard-token': dashToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        date: '2027-01-01',
        bank: 'td',
        merchant: 'Maxi Grocery',
        category: 'Groceries',
        originalAmount: 45.5,
        originalCurrency: 'CAD',
        direction: 'expense',
        notes: 'Weekly groceries',
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { transaction: EnrichedTransaction };
    expect(created.transaction.amountCad).toBe(45.5);
    expect(created.transaction.amountUsd).toBe(31.85);
    expect(getSheetRows()).toHaveLength(1);

    // Update budget settings & category targets via PUT /api/dashboard/budget
    const budgetPut = await fetch(`${baseUrl}/api/dashboard/budget`, {
      method: 'PUT',
      headers: {
        'x-dashboard-token': dashToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        monthlyLimit: 1350,
        fixedBills: [
          { name: 'Rent', amount: 500 },
          { name: 'Transport', amount: 110 },
          { name: 'SIM Card', amount: 40 },
        ],
        categoryTargets: { Groceries: 340, 'Food & Dining': 200 },
      }),
    });
    expect(budgetPut.status).toBe(200);
    const budgetJson = (await budgetPut.json()) as {
      config: { monthlyLimit: number; fixedBills: Array<{ name: string; amount: number }> };
      categoryTargets: Record<string, number>;
    };
    expect(budgetJson.config.monthlyLimit).toBe(1350);
    expect(budgetJson.config.fixedBills).toHaveLength(3);
    expect(budgetJson.categoryTargets.Groceries).toBe(340);

    // Delete manual transaction
    const delRes = await fetch(
      `${baseUrl}/api/dashboard/transactions/${created.transaction.fingerprint}`,
      {
        method: 'DELETE',
        headers: { 'x-dashboard-token': dashToken },
      },
    );
    expect(delRes.status).toBe(200);
    expect(getSheetRows()).toHaveLength(0);
  });
});
