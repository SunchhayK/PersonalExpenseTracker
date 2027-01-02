import type { AccountBase, Transaction as PlaidTransaction } from 'plaid';
import type { IngestionSource, UniformTransaction } from '../../types/transaction.js';
import { categorizeMerchant } from '../categorize.js';
import { buildTransactionFingerprint } from '../fingerprint.js';
import { parseCsvRows } from '../parsers/csv.js';
import {
  detectCurrencyFromToken,
  isPlainRecord,
  isValidIsoCurrency,
  normalizeCurrency,
  parseStrictAmount,
  sanitizeCardLabel,
  sanitizeMerchant,
} from '../parsers/normalize.js';
import {
  CANADIAN_NON_EXPENSE_REGEX,
  CANADIAN_REFUND_REGEX,
  extractMaskedLast4,
  isCanadianCardBillPaymentOrTransfer,
  parseCanadianDate,
  parseCanadianPdfText,
  parseCanadianPlaidTransactions,
  parseCanadianWebhook,
  type CanadianBankProfile,
  type CanadianBankRawData,
} from '../plaid/canadianBankParser.js';

export type BmoRawData = CanadianBankRawData;

export const BMO_BANK_PROFILE: CanadianBankProfile = {
  bankCode: 'bmo',
  bankPrefix: 'BMO',
  defaultCardLabel: 'BMO Mastercard',
  fallbackMerchant: 'BMO Card Purchase',
  plaidFallbackMerchant: 'BMO Transaction',
};

export function parseBmoPlaidTransactions(
  transactions: PlaidTransaction[],
  accounts: AccountBase[],
  defaultCurrency = 'CAD',
): UniformTransaction[] {
  return parseCanadianPlaidTransactions(BMO_BANK_PROFILE, transactions, accounts, defaultCurrency);
}

/**
 * Pure parser for BMO Online Banking CSV statement exports.
 * Supports:
 * 1. BMO Credit Card CSV (`Item #,Card #,Transaction Date,Posting Date,Transaction Amount,Description`)
 *    including leading metadata preamble rows and YYYYMMDD dates.
 * 2. BMO Chequing/Debit CSV (`First Bank Card,Transaction Type,Date Posted,Transaction Amount,Description`).
 * 3. Generic Debit/Credit or single signed Amount CSVs.
 */
export function parseBmoCsvText(text: string, defaultCurrency = 'CAD'): UniformTransaction[] {
  if (typeof text !== 'string' || !text.trim()) return [];

  const safeDefault = normalizeCurrency(defaultCurrency, 'CAD');
  const rows = parseCsvRows(text);
  if (rows.length === 0) return [];

  // BMO CSV exports often start with 1-3 preamble metadata lines ("Following data is valid as of...")
  let headerRowIdx = -1;
  const maxHeaderScan = Math.min(rows.length, 10);
  for (let i = 0; i < maxHeaderScan; i += 1) {
    const lower = rows[i]!.map((c) => c.trim().toLowerCase());
    const hasDateCol = lower.some((c) => c.includes('date'));
    const hasAmountOrDescCol = lower.some(
      (c) =>
        c.includes('description') ||
        c.includes('merchant') ||
        c.includes('amount') ||
        c.includes('debit') ||
        c.includes('outflow'),
    );
    if (hasDateCol && hasAmountOrDescCol) {
      headerRowIdx = i;
      break;
    }
  }

  const hasHeader = headerRowIdx >= 0;
  const header = hasHeader ? rows[headerRowIdx]!.map((c) => c.trim().toLowerCase()) : [];
  const dataRows = hasHeader ? rows.slice(headerRowIdx + 1) : rows;

  const idxTxDate = hasHeader
    ? header.findIndex((h) => h.includes('transaction date') || h.includes('date posted'))
    : -1;
  const idxDate =
    idxTxDate >= 0
      ? idxTxDate
      : hasHeader
        ? header.findIndex((h) => h.includes('date'))
        : 0;
  const idxPostDate = hasHeader
    ? header.findIndex((h) => h.includes('posting date') || h.includes('date posted'))
    : -1;
  const idxDesc = hasHeader
    ? header.findIndex(
        (h) => h.includes('description') || h.includes('merchant') || h.includes('payee'),
      )
    : 1;
  const idxCard = hasHeader
    ? header.findIndex((h) => h.includes('card #') || h.includes('first bank card'))
    : -1;
  const isBankCardCsv = idxCard >= 0 && header[idxCard]!.includes('first bank card');
  const idxTxType = hasHeader
    ? header.findIndex((h) => h === 'transaction type' || h === 'type')
    : -1;
  const idxDebit = hasHeader
    ? header.findIndex((h) => h.includes('debit') || h.includes('outflow') || h.includes('charge'))
    : 2;
  const idxCredit = hasHeader
    ? header.findIndex((h) => h.includes('credit') || h.includes('inflow'))
    : 3;
  const idxAmount = hasHeader
    ? header.findIndex((h) => h === 'amount' || h === 'transaction amount')
    : -1;
  const idxCurrency = hasHeader
    ? header.findIndex((h) => h.includes('currency') || h === 'ccy')
    : -1;

  const results: UniformTransaction[] = [];

  for (const row of dataRows) {
    const rawPrimaryDate = row[idxDate >= 0 ? idxDate : 0] ?? '';
    const rawFallbackDate = idxPostDate >= 0 ? (row[idxPostDate] ?? '') : '';
    const date = parseCanadianDate(rawPrimaryDate) ?? parseCanadianDate(rawFallbackDate);
    if (!date) continue;

    const rawDesc = (row[idxDesc >= 0 ? idxDesc : 1] ?? '').replace(/^\[[A-Z]{2}\]\s*/, '');
    const merchant = sanitizeMerchant(rawDesc, '');
    if (!merchant || isCanadianCardBillPaymentOrTransfer(merchant)) continue;

    let originalAmount: number;
    let direction: 'expense' | 'refund';
    let amountToken = '';

    if (idxDebit < 0 && idxCredit < 0 && idxAmount >= 0) {
      amountToken = row[idxAmount] ?? '';
      const val = parseStrictAmount(amountToken);
      if (val === null) continue;
      originalAmount = Math.abs(val);

      const txType = idxTxType >= 0 ? (row[idxTxType] ?? '').trim().toUpperCase() : '';
      if (txType === 'DEBIT') {
        direction = 'expense';
      } else if (txType === 'CREDIT') {
        if (!CANADIAN_REFUND_REGEX.test(merchant) && CANADIAN_NON_EXPENSE_REGEX.test(merchant)) {
          continue;
        }
        direction = 'refund';
      } else if (isBankCardCsv) {
        if (val > 0 && !CANADIAN_REFUND_REGEX.test(merchant) && CANADIAN_NON_EXPENSE_REGEX.test(merchant)) {
          continue;
        }
        direction = val < 0 ? 'expense' : 'refund';
      } else {
        // BMO Credit Card CSV: positive Transaction Amount = purchase, negative = refund/payment
        direction = val < 0 || CANADIAN_REFUND_REGEX.test(merchant) ? 'refund' : 'expense';
      }
    } else {
      const debitToken = idxDebit >= 0 ? (row[idxDebit] ?? '') : '';
      const creditToken = idxCredit >= 0 ? (row[idxCredit] ?? '') : '';
      const debit = debitToken ? parseStrictAmount(debitToken) : null;
      const credit = creditToken ? parseStrictAmount(creditToken) : null;

      if (debit !== null) {
        originalAmount = Math.abs(debit);
        direction = 'expense';
        amountToken = debitToken;
      } else if (credit !== null) {
        originalAmount = Math.abs(credit);
        direction = 'refund';
        amountToken = creditToken;
      } else {
        continue;
      }
    }

    const currencyCell = idxCurrency >= 0 ? (row[idxCurrency] ?? '').trim() : '';
    if (currencyCell && !isValidIsoCurrency(currencyCell)) {
      continue;
    }
    const currency = currencyCell
      ? currencyCell.toUpperCase()
      : detectCurrencyFromToken(amountToken, safeDefault, true);

    const last4 = idxCard >= 0 ? extractMaskedLast4(row[idxCard]) : null;
    const baseLabel = isBankCardCsv ? 'BMO Debit' : BMO_BANK_PROFILE.defaultCardLabel;
    const cardLabel = sanitizeCardLabel(
      last4 ? `${baseLabel} *${last4}` : baseLabel,
      BMO_BANK_PROFILE.defaultCardLabel,
    );

    results.push({
      fingerprint: buildTransactionFingerprint({
        bank: 'bmo',
        date,
        originalAmount,
        originalCurrency: currency,
        direction,
        merchant,
      }),
      date,
      occurredAt: `${date}T12:00:00.000Z`,
      bank: 'bmo',
      cardLabel,
      merchant,
      category: categorizeMerchant(merchant),
      originalAmount,
      originalCurrency: currency,
      direction,
      source: 'csv_statement',
    });
  }

  return results;
}

export function parseBmoPdfText(text: string, defaultCurrency = 'CAD'): UniformTransaction[] {
  return parseCanadianPdfText(BMO_BANK_PROFILE, text, defaultCurrency);
}

export function parseBmoWebhook(
  payload: Record<string, unknown>,
  source: IngestionSource,
  defaultCurrency = 'CAD',
  timezone?: string,
): UniformTransaction[] {
  return parseCanadianWebhook(BMO_BANK_PROFILE, payload, source, defaultCurrency, timezone);
}

export function parseBmoToUniform(
  raw: BmoRawData,
  defaultCurrency = 'CAD',
): UniformTransaction[] {
  if (!isPlainRecord(raw)) return [];

  switch (raw.kind) {
    case 'plaid_sync':
      return parseBmoPlaidTransactions(raw.transactions, raw.accounts, defaultCurrency);
    case 'csv_text':
      return parseBmoCsvText(raw.text, defaultCurrency);
    case 'pdf_text':
      return parseBmoPdfText(raw.text, defaultCurrency);
    case 'webhook':
      return parseBmoWebhook(raw.payload, raw.source, defaultCurrency, raw.timezone);
    default:
      return [];
  }
}
