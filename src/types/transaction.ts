export type BankCode = 'aba' | 'td' | 'bmo' | 'rbc';

export const BANK_CODES: readonly BankCode[] = ['aba', 'td', 'bmo', 'rbc'] as const;

export function isBankCode(value: string): value is BankCode {
  return (BANK_CODES as readonly string[]).includes(value);
}

export type IngestionSource =
  | 'plaid_sync'
  | 'pdf_statement'
  | 'csv_statement'
  | 'apple_pay_webhook'
  | 'push_webhook'
  | 'manual_web';

export type TransactionDirection = 'expense' | 'refund';

export interface UniformTransaction {
  fingerprint: string;
  externalId?: string;
  /** YYYY-MM-DD */
  date: string;
  /** ISO-8601 timestamp */
  occurredAt: string;
  bank: BankCode;
  cardLabel: string;
  merchant: string;
  category: string;
  /** Positive numeric value in originalCurrency */
  originalAmount: number;
  /** Uppercase ISO-4217 currency code, e.g. USD, CAD, KHR, JPY */
  originalCurrency: string;
  direction: TransactionDirection;
  /** Signed or positive expense amount converted to USD (expenses positive, refunds negative) */
  amountUsd?: number;
  /** Signed or positive expense amount converted to CAD (expenses positive, refunds negative) */
  amountCad?: number;
  source: IngestionSource;
  notes?: string;
}

export interface EnrichedTransaction extends UniformTransaction {
  amountUsd: number;
  amountCad: number;
  fxRateDate: string;
}

export interface StoredTransaction extends EnrichedTransaction {
  sheetSynced: boolean;
  isFixedOverride?: boolean;
  isExcluded?: boolean;
}

export interface IngestionSummary {
  bank: BankCode;
  source: IngestionSource;
  parsedCount: number;
  insertedCount: number;
  skippedDuplicateCount: number;
  reconciledCount: number;
  queuedOutboxCount: number;
  outboxError?: string;
  insertedTransactions: EnrichedTransaction[];
}

export interface OutboxFlushResult {
  flushedCount: number;
  remainingCount: number;
  error?: string;
}

export interface DailySpendingSummary {
  date: string;
  timezone: string;
  transactionCount: number;
  excludedCount?: number;
  totalUsd: number;
  totalCad: number;
  byBank: Record<string, { count: number; usd: number; cad: number }>;
  byCategory: Record<string, { count: number; usd: number; cad: number }>;
  byOriginalCurrency: Record<string, number>;
  transactions: EnrichedTransaction[];
}
