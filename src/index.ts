import { AbaBankStrategy } from './banks/aba/abaStrategy.js';
import { BmoBankStrategy } from './banks/bmo/bmoStrategy.js';
import { BankStrategyFactory } from './banks/factory.js';
import { RbcBankStrategy } from './banks/rbc/rbcStrategy.js';
import { PlaidGateway } from './banks/td/plaidClient.js';
import { TdBankStrategy } from './banks/td/tdStrategy.js';
import {
  buildTransactionAlertKeyboard,
  createTelegramBot,
  registerBotMenu,
} from './bot/telegramBot.js';
import { BudgetService } from './budget/budgetService.js';
import { loadConfig } from './config.js';
import { TrackerStore } from './db/store.js';
import { FxConverter } from './fx/converter.js';
import { createAppHttpServer } from './http/server.js';
import {
  IngestionService,
  SETTING_SHEET_ID,
  SETTING_SHEET_TITLE,
} from './pipeline/ingestionService.js';
import { extractSpreadsheetId, GoogleSheetsLedger } from './sheets/googleSheets.js';
import { TrackerScheduler } from './summary/scheduler.js';
import { SummaryService } from './summary/summaryService.js';
import type { EnrichedTransaction } from './types/transaction.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const store = new TrackerStore(config.SQLITE_DB_PATH, config.API_AUTH_TOKEN);

  const ledger = new GoogleSheetsLedger({
    jsonPath: config.GOOGLE_SERVICE_ACCOUNT_JSON_PATH,
    email: config.GOOGLE_SERVICE_ACCOUNT_EMAIL,
    privateKey: config.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY,
  });

  // Optionally bootstrap default Google Sheet from env if none saved yet
  if (!store.getSetting(SETTING_SHEET_ID) && config.DEFAULT_GOOGLE_SHEET_URL) {
    const sheetId = extractSpreadsheetId(config.DEFAULT_GOOGLE_SHEET_URL);
    if (sheetId) {
      try {
        const init = await ledger.initializeSheet(sheetId);
        store.setSetting(SETTING_SHEET_ID, init.spreadsheetId);
        store.setSetting(SETTING_SHEET_TITLE, init.title);
        store.seedSheetFingerprints(init.existingFingerprints);
        console.log(`[sheets] Initialized default sheet "${init.title}" (${init.spreadsheetId})`);
      } catch (err) {
        console.warn('[sheets] Failed to bootstrap DEFAULT_GOOGLE_SHEET_URL:', err);
      }
    }
  }

  const plaid = new PlaidGateway({
    clientId: config.PLAID_CLIENT_ID,
    secret: config.PLAID_SECRET,
    env: config.PLAID_ENV,
    countryCodes: config.PLAID_COUNTRY_CODES,
    redirectUri: config.PLAID_REDIRECT_URI,
  });

  // Factory + Strategy registration: add future banks here without changing pipeline logic
  const factory = new BankStrategyFactory([
    new AbaBankStrategy(),
    new TdBankStrategy(store, plaid),
    new BmoBankStrategy(store, plaid),
    new RbcBankStrategy(store, plaid),
  ]);

  const fx = new FxConverter(store);
  const ingestion = new IngestionService(factory, fx, store, ledger);
  const summaryService = new SummaryService(store);
  const budgetService = new BudgetService(store, summaryService);

  const activeSheetId = ingestion.getActiveSheetId();
  if (activeSheetId) {
    try {
      const addedSummaryRows = await ledger.ensureSummaryBankRows(activeSheetId);
      if (addedSummaryRows > 0) {
        console.log(`[sheets] Added ${addedSummaryRows} missing bank row(s) to Summary tab`);
      }
    } catch (err) {
      console.warn('[sheets] Failed to check Summary bank rows on startup:', err);
    }
  }

  if (store.getUnsyncedCount() > 0 && activeSheetId) {
    const flush = await ingestion.flushOutbox();
    if (flush.flushedCount > 0) {
      console.log(`[outbox] Flushed ${flush.flushedCount} queued transaction(s) on startup`);
    } else if (flush.error) {
      console.warn(`[outbox] Startup flush deferred (${flush.remainingCount} queued):`, flush.error);
    }
  }

  let scheduler: TrackerScheduler | null = null;

  const bot = createTelegramBot({
    botToken: config.TELEGRAM_BOT_TOKEN,
    allowedUserId: config.TELEGRAM_ALLOWED_USER_ID,
    apiAuthToken: config.API_AUTH_TOKEN,
    publicBaseUrl: config.PUBLIC_BASE_URL,
    store,
    ledger,
    factory,
    ingestion,
    summaryService,
    budgetService,
    fx,
    plaid,
    getScheduler: () => scheduler,
  });

  const notifyUser = async (
    text: string,
    options?: { transactions?: EnrichedTransaction[] },
  ): Promise<void> => {
    const kb =
      options?.transactions && options.transactions.length > 0
        ? buildTransactionAlertKeyboard(options.transactions)
        : undefined;
    await bot.api.sendMessage(
      config.TELEGRAM_ALLOWED_USER_ID,
      text,
      kb ? { reply_markup: kb } : undefined,
    );
  };

  scheduler = new TrackerScheduler(ingestion, summaryService, notifyUser, budgetService);

  const httpServer = createAppHttpServer({
    apiAuthToken: config.API_AUTH_TOKEN,
    allowedTelegramUserId: config.TELEGRAM_ALLOWED_USER_ID,
    publicBaseUrl: config.PUBLIC_BASE_URL,
    factory,
    ingestion,
    store,
    plaid,
    summaryService,
    budgetService,
    notifyUser,
  });

  await new Promise<void>((resolve) => {
    httpServer.listen(config.HTTP_PORT, config.HTTP_HOST, () => {
      console.log(`[http] Listening on http://${config.HTTP_HOST}:${config.HTTP_PORT}`);
      resolve();
    });
  });

  scheduler.start();
  console.log(
    `[scheduler] Daily summary scheduled at ${summaryService.getDailySummaryTime().normalized} (${summaryService.getActiveTimezone()})`,
  );

  const shutdown = async (signal: string): Promise<void> => {
    console.log(`[app] Received ${signal}, shutting down...`);
    scheduler?.stop();
    await bot.stop();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    store.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  try {
    await registerBotMenu(bot);
    console.log('[telegram] Registered bot command menu');
  } catch (err) {
    console.warn('[telegram] Failed to register bot command menu:', err);
  }

  console.log('[telegram] Starting long polling...');
  await bot.start();
}

main().catch((err) => {
  console.error('[app] Fatal startup error:', err);
  process.exit(1);
});
