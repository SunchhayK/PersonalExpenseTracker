import crypto from 'node:crypto';
import type { BankCode, TransactionDirection } from '../types/transaction.js';

/**
 * Normalizes ASCII and Unicode/Khmer merchant text while preserving combining marks
 * so distinct non-Latin merchant names never collapse to an empty string.
 */
export function normalizeMerchant(merchant: string): string {
  if (typeof merchant !== 'string') return '';
  return merchant
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ')
    .trim()
    .slice(0, 48);
}

/**
 * Generates a deterministic SHA-256 fingerprint so repeated syncs or overlapping
 * statement uploads never double-log the same transaction.
 */
export function buildTransactionFingerprint(parts: {
  bank: BankCode;
  date: string;
  originalAmount: number;
  originalCurrency: string;
  direction: TransactionDirection;
  merchant: string;
  externalId?: string;
}): string {
  const externalId = typeof parts.externalId === 'string' ? parts.externalId.trim() : '';
  const safeAmount = Number.isFinite(parts.originalAmount) ? Math.abs(parts.originalAmount) : 0;
  const safeCurrency =
    typeof parts.originalCurrency === 'string' ? parts.originalCurrency.trim().toUpperCase() : '';
  const canonical = externalId
    ? `${parts.bank}|ext|${externalId}`
    : [
        parts.bank,
        parts.date,
        parts.direction,
        safeCurrency,
        safeAmount.toFixed(2),
        normalizeMerchant(parts.merchant),
      ].join('|');

  return crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 24);
}
