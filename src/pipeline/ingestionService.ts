import { categorizeMerchant } from '../banks/categorize.js';
import type { BankStrategyFactory } from '../banks/factory.js';
import { buildTransactionFingerprint } from '../banks/fingerprint.js';
import { isValidTimeZone, sanitizeCardLabel, sanitizeMerchant, sanitizeOptionalString } from '../banks/parsers/normalize.js';
import { extractPdfText } from '../banks/parsers/pdf.js';
import type { BankFetchInput } from '../banks/strategy.js';
import type { TrackerStore } from '../db/store.js';
import type { FxConverter } from '../fx/converter.js';
import type { ExpenseLedger } from '../sheets/googleSheets.js';
import {
  isBankCode,
  type BankCode,
  type EnrichedTransaction,
  type IngestionSummary,
  type OutboxFlushResult,
  type UniformTransaction,
} from '../types/transaction.js';

const DEFAULT_CARD_LABEL_BY_BANK: Record<BankCode, string> = {
  aba: 'ABA Visa',
  td: 'TD Visa',
  bmo: 'BMO Mastercard',
  rbc: 'RBC Visa',
};

export const SETTING_SHEET_ID = 'google_sheet_id';
export const SETTING_SHEET_TITLE = 'google_sheet_title';
export const SETTING_TIMEZONE = 'timezone';

export class ConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigurationError';
  }
}

export interface PullSyncOutcome {
  bank: BankCode;
  displayName: string;
  ok: boolean;
  summary?: IngestionSummary;
  error?: string;
}

export interface PullSyncBatchResult {
  outcomes: PullSyncOutcome[];
  outbox: OutboxFlushResult;
}

export interface SheetMirrorSyncResult {
  deletedCount: number;
  updatedCount: number;
  skipped?: boolean;
  error?: string;
}

export interface SheetRewriteSyncResult {
  syncedCount: number;
  skipped?: boolean;
  error?: string;
}

export interface ManualTransactionInput {
  date: string;
  bank: BankCode;
  cardLabel?: string;
  merchant: string;
  category?: string;
  originalAmount: number;
  originalCurrency: string;
  direction: 'expense' | 'refund';
  notes?: string;
}

export class IngestionService {
  private outboxChain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly factory: BankStrategyFactory,
    private readonly fx: FxConverter,
    private readonly store: TrackerStore,
    private readonly ledger: ExpenseLedger,
  ) {}

  private runWithOutboxLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.outboxChain.then(fn, fn);
    this.outboxChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * Serialized flush of all durably queued SQLite transactions (sheet_synced = 0)
   * to Google Sheets. Never reads and appends the same outbox rows concurrently.
   */
  async flushOutbox(): Promise<OutboxFlushResult> {
    return this.runWithOutboxLock(async () => {
      const sheetId = this.getActiveSheetId();
      if (!sheetId) {
        return {
          flushedCount: 0,
          remainingCount: this.store.getUnsyncedCount(),
          error: 'No Google Sheet configured',
        };
      }

      const unsynced = this.store.getUnsyncedTransactions();
      if (unsynced.length === 0) {
        return { flushedCount: 0, remainingCount: 0 };
      }

      try {
        await this.ledger.appendTransactions(sheetId, unsynced);
        this.store.markTransactionsSheetSynced(unsynced.map((tx) => tx.fingerprint));
        return {
          flushedCount: unsynced.length,
          remainingCount: this.store.getUnsyncedCount(),
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          flushedCount: 0,
          remainingCount: this.store.getUnsyncedCount(),
          error: message,
        };
      }
    });
  }

  /**
   * Pulls the current Transactions tab from Google Sheets and mirrors deletions
   * and manual edits back into SQLite. Serialized behind the outbox lock so it
   * never races against an in-flight append.
   */
  async syncFromSheet(): Promise<SheetMirrorSyncResult> {
    return this.runWithOutboxLock(async () => {
      const sheetId = this.getActiveSheetId();
      if (!sheetId || !this.ledger.readTransactions) {
        return { deletedCount: 0, updatedCount: 0, skipped: true };
      }

      try {
        const rows = await this.ledger.readTransactions(sheetId);
        const { deletedCount, updatedCount } = this.store.reconcileWithSheetRows(rows);
        return { deletedCount, updatedCount };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { deletedCount: 0, updatedCount: 0, error: message };
      }
    });
  }

  /**
   * Rewrites the Google Sheet Transactions tab from SQLite's active (non-excluded) rows.
   * Used after toggling Count/Ignore, editing, or deleting rows from Telegram or the web dashboard
   * so Summary tab formulas stay accurate and never shift.
   */
  async syncAllToSheet(): Promise<SheetRewriteSyncResult> {
    return this.runWithOutboxLock(async () => {
      const sheetId = this.getActiveSheetId();
      if (!sheetId || !this.ledger.rewriteTransactions) {
        return { syncedCount: 0, skipped: true };
      }

      try {
        const active = this.store.getActiveTransactionsChronological();
        const syncedCount = await this.ledger.rewriteTransactions(sheetId, active);
        this.store.markTransactionsSheetSynced(active.map((tx) => tx.fingerprint));
        return { syncedCount };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { syncedCount: 0, error: message };
      }
    });
  }

  async addManualTransaction(input: ManualTransactionInput): Promise<{
    transaction: EnrichedTransaction;
    status: 'inserted' | 'duplicate';
    outboxError?: string;
  }> {
    const merchant = sanitizeMerchant(input.merchant, '');
    if (!merchant) {
      throw new Error('Merchant name is required.');
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date)) {
      throw new Error('Date must use YYYY-MM-DD format.');
    }
    if (!Number.isFinite(input.originalAmount) || input.originalAmount <= 0) {
      throw new Error('Amount must be a positive number.');
    }

    const currency = input.originalCurrency.trim().toUpperCase();
    const direction = input.direction === 'refund' ? 'refund' : 'expense';
    const bank: BankCode = isBankCode(input.bank) ? input.bank : 'aba';
    const cardLabel = sanitizeCardLabel(
      input.cardLabel,
      DEFAULT_CARD_LABEL_BY_BANK[bank],
    );
    const category =
      sanitizeOptionalString(input.category, 60) ?? categorizeMerchant(merchant);
    const notes = sanitizeOptionalString(input.notes, 500);

    const fingerprint = buildTransactionFingerprint({
      bank,
      date: input.date,
      originalAmount: input.originalAmount,
      originalCurrency: currency,
      direction,
      merchant,
    });

    if (this.store.hasTransaction(fingerprint, bank)) {
      const existing = this.store.getTransactionByFingerprint(fingerprint);
      if (existing) {
        return { transaction: existing, status: 'duplicate' };
      }
    }

    const converted = await this.fx.convertToUsdAndCad(
      input.originalAmount,
      currency,
      input.date,
      direction,
    );

    const enriched: EnrichedTransaction = {
      fingerprint,
      date: input.date,
      occurredAt: `${input.date}T12:00:00.000Z`,
      bank,
      cardLabel,
      merchant,
      category,
      originalAmount: Math.abs(input.originalAmount),
      originalCurrency: currency,
      direction,
      amountUsd: converted.amountUsd,
      amountCad: converted.amountCad,
      fxRateDate: converted.fxRateDate,
      source: 'manual_web',
      notes,
    };

    const outcome = this.store.reconcileOrInsertTransaction(enriched, { sheetSynced: false });
    if (outcome === 'duplicate') {
      return { transaction: enriched, status: 'duplicate' };
    }

    const flush = this.getActiveSheetId() ? await this.flushOutbox() : null;
    return {
      transaction: enriched,
      status: 'inserted',
      ...(flush?.error ? { outboxError: flush.error } : {}),
    };
  }

  getActiveSheetId(): string | null {
    return this.store.getSetting(SETTING_SHEET_ID);
  }

  getActiveTimezone(): string {
    const saved = this.store.getSetting(SETTING_TIMEZONE)?.trim();
    return saved && isValidTimeZone(saved) ? saved : 'America/Montreal';
  }

  async ingestWithStrategy(
    bankCode: BankCode,
    input: BankFetchInput,
    options?: { deferOutboxFlush?: boolean },
  ): Promise<IngestionSummary> {
    const strategy = this.factory.get(bankCode);
    const effectiveInput: BankFetchInput =
      input.kind === 'webhook' && !input.timezone
        ? { ...input, timezone: this.getActiveTimezone() }
        : input;
    const raw = await strategy.fetchRaw(effectiveInput);
    const parsed = strategy.parseToUniform(raw);

    return this.persistUniformTransactions(bankCode, raw.source, parsed, options);
  }

  async ingestWebhook(
    bankCode: BankCode,
    payload: Record<string, unknown>,
    options?: { deferOutboxFlush?: boolean },
  ): Promise<IngestionSummary> {
    return this.ingestWithStrategy(
      bankCode,
      { kind: 'webhook', payload, timezone: this.getActiveTimezone() },
      options,
    );
  }

  async ingestDocument(options: {
    filename: string;
    buffer: Buffer;
    bankHint?: BankCode;
  }): Promise<IngestionSummary> {
    const lowerName = options.filename.toLowerCase();
    const isPdf = lowerName.endsWith('.pdf');
    const isCsv = lowerName.endsWith('.csv') || lowerName.endsWith('.txt');

    if (!isPdf && !isCsv) {
      throw new Error('Unsupported file type. Send a PDF or CSV bank statement.');
    }

    const previewText = isPdf
      ? await extractPdfText(options.buffer)
      : options.buffer.toString('utf8');

    const strategy = options.bankHint
      ? this.factory.get(options.bankHint)
      : this.factory.detectForDocument(options.filename, previewText);

    if (!strategy) {
      const supported = this.factory
        .listCodes()
        .map((code) => `"${code}"`)
        .join(', ');
      throw new Error(
        `Could not auto-detect which bank this statement is from. Resend it with caption ${supported}.`,
      );
    }

    if (isPdf) {
      // Reuse already-extracted text cleanly via strategy.parseToUniform
      const raw = {
        bank: strategy.bankCode,
        source: 'pdf_statement' as const,
        data: { kind: 'pdf_text', filename: options.filename, text: previewText },
      };
      const parsed = strategy.parseToUniform(raw);
      return this.persistUniformTransactions(strategy.bankCode, 'pdf_statement', parsed);
    }

    return this.ingestWithStrategy(strategy.bankCode, {
      kind: 'csv',
      filename: options.filename,
      content: previewText,
    });
  }

  async syncAllWithOutbox(): Promise<PullSyncBatchResult> {
    const strategies = this.factory.listPullStrategies();
    const outcomes: PullSyncOutcome[] = [];

    for (const strategy of strategies) {
      try {
        const summary = await this.ingestWithStrategy(
          strategy.bankCode,
          { kind: 'pull' },
          { deferOutboxFlush: true },
        );
        outcomes.push({
          bank: strategy.bankCode,
          displayName: strategy.displayName,
          ok: true,
          summary,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.store.recordSyncLog({
          bank: strategy.bankCode,
          source: 'plaid_sync',
          syncedAt: new Date().toISOString(),
          insertedCount: 0,
          skippedCount: 0,
          status: 'error',
          errorMessage: message,
        });
        outcomes.push({
          bank: strategy.bankCode,
          displayName: strategy.displayName,
          ok: false,
          error: message,
        });
      }
    }

    const outbox = await this.flushOutbox();
    for (const outcome of outcomes) {
      if (!outcome.ok || !outcome.summary) continue;
      const fps = outcome.summary.insertedTransactions.map((tx) => tx.fingerprint);
      const queued =
        fps.length === 0 || (!outbox.error && outbox.remainingCount === 0)
          ? 0
          : this.store.countUnsyncedByFingerprints(fps);
      outcome.summary.queuedOutboxCount = queued;
      if (outbox.error && queued > 0) {
        outcome.summary.outboxError = outbox.error;
      } else {
        delete outcome.summary.outboxError;
      }
    }

    return { outcomes, outbox };
  }

  async syncAllPullBanks(): Promise<PullSyncOutcome[]> {
    const { outcomes } = await this.syncAllWithOutbox();
    return outcomes;
  }

  private async persistUniformTransactions(
    bank: BankCode,
    source: IngestionSummary['source'],
    uniformList: UniformTransaction[],
    options?: { deferOutboxFlush?: boolean },
  ): Promise<IngestionSummary> {
    const sheetId = this.getActiveSheetId();
    if (!sheetId) {
      throw new ConfigurationError(
        'No Google Sheet configured yet. Send /set_sheet <google-sheet-url> in Telegram first.',
      );
    }

    const insertedTransactions: EnrichedTransaction[] = [];
    const seenInBatch = new Set<string>();
    let skippedDuplicateCount = 0;
    let reconciledCount = 0;

    for (const tx of uniformList) {
      if (
        seenInBatch.has(tx.fingerprint) ||
        this.store.hasTransaction(tx.fingerprint, tx.bank, tx.externalId)
      ) {
        skippedDuplicateCount += 1;
        continue;
      }
      seenInBatch.add(tx.fingerprint);

      const converted = await this.fx.convertToUsdAndCad(
        tx.originalAmount,
        tx.originalCurrency,
        tx.date,
        tx.direction,
      );

      const enriched: EnrichedTransaction = {
        ...tx,
        amountUsd: converted.amountUsd,
        amountCad: converted.amountCad,
        fxRateDate: converted.fxRateDate,
      };

      const outcome = this.store.reconcileOrInsertTransaction(enriched, { sheetSynced: false });
      if (outcome === 'duplicate') {
        skippedDuplicateCount += 1;
      } else if (outcome === 'reconciled') {
        reconciledCount += 1;
      } else {
        insertedTransactions.push(enriched);
      }
    }

    // Attempt Google Sheets outbox flush after durable SQLite commit (unless caller batches the flush).
    // Transient Google Sheets errors leave rows queued (sheet_synced = 0) for automatic retry.
    const flush = options?.deferOutboxFlush ? null : await this.flushOutbox();
    const queuedOutboxCount = this.store.countUnsyncedByFingerprints(
      insertedTransactions.map((tx) => tx.fingerprint),
    );

    this.store.recordSyncLog({
      bank,
      source,
      syncedAt: new Date().toISOString(),
      insertedCount: insertedTransactions.length,
      skippedCount: skippedDuplicateCount + reconciledCount,
      status: flush?.error ? 'error' : 'ok',
      errorMessage: flush?.error ? `Sheets outbox pending: ${flush.error}` : null,
    });

    return {
      bank,
      source,
      parsedCount: uniformList.length,
      insertedCount: insertedTransactions.length,
      skippedDuplicateCount,
      reconciledCount,
      queuedOutboxCount,
      ...(flush?.error ? { outboxError: flush.error } : {}),
      insertedTransactions,
    };
  }
}
