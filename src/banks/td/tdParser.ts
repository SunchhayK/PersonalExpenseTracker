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
  sanitizeMerchant,
} from '../parsers/normalize.js';
import {
  CANADIAN_REFUND_REGEX,
  isCanadianCardBillPaymentOrTransfer,
  parseCanadianDate,
  parseCanadianPdfText,
  parseCanadianPlaidTransactions,
  parseCanadianWebhook,
  type CanadianBankProfile,
  type CanadianBankRawData,
} from '../plaid/canadianBankParser.js';

export type TdRawData = CanadianBankRawData;

export const TD_BANK_PROFILE: CanadianBankProfile = {
  bankCode: 'td',
  bankPrefix: 'TD',
  defaultCardLabel: 'TD Visa',
  fallbackMerchant: 'TD Card Purchase',
  plaidFallbackMerchant: 'TD Transaction',
};

/**
 * Pure parser for Plaid /transactions/sync records into UniformTransaction[].
 * Deduplicates same-batch modified records (later entry wins) before filtering.
 */
export function parseTdPlaidTransactions(
  transactions: PlaidTransaction[],
  accounts: AccountBase[],
  defaultCurrency = 'CAD',
): UniformTransaction[] {
  return parseCanadianPlaidTransactions(TD_BANK_PROFILE, transactions, accounts, defaultCurrency);
}

/**
 * Pure parser for TD EasyWeb / TD App CSV statement exports.
 * Supports TD's headerless 5-column CSV (`Date,Description,Debit,Credit,Balance`)
 * and CSV files with explicit Debit/Credit or single signed Amount headers.
 */
export function parseTdCsvText(text: string, defaultCurrency = 'CAD'): UniformTransaction[] {
  if (typeof text !== 'string' || !text.trim()) return [];

  const safeDefault = normalizeCurrency(defaultCurrency, 'CAD');
  const rows = parseCsvRows(text);
  if (rows.length === 0) return [];

  const firstLower = rows[0]!.map((c) => c.toLowerCase());
  const hasHeader = firstLower.some(
    (c) =>
      c.includes('date') ||
      c.includes('description') ||
      c.includes('debit') ||
      c.includes('outflow'),
  );

  const header = hasHeader ? firstLower : [];
  const dataRows = hasHeader ? rows.slice(1) : rows;

  const idxDate = hasHeader ? header.findIndex((h) => h.includes('date')) : 0;
  const idxDesc = hasHeader
    ? header.findIndex(
        (h) => h.includes('description') || h.includes('merchant') || h.includes('payee'),
      )
    : 1;
  const idxDebit = hasHeader
    ? header.findIndex((h) => h.includes('debit') || h.includes('outflow') || h.includes('charge'))
    : 2;
  const idxCredit = hasHeader
    ? header.findIndex((h) => h.includes('credit') || h.includes('inflow'))
    : 3;
  const idxAmount = hasHeader ? header.findIndex((h) => h === 'amount') : -1;
  const idxCurrency = hasHeader
    ? header.findIndex((h) => h.includes('currency') || h === 'ccy')
    : -1;

  const results: UniformTransaction[] = [];

  for (const row of dataRows) {
    const date = parseCanadianDate(row[idxDate >= 0 ? idxDate : 0] ?? '');
    if (!date) continue;

    const merchant = sanitizeMerchant(row[idxDesc >= 0 ? idxDesc : 1], '');
    if (!merchant || isCanadianCardBillPaymentOrTransfer(merchant)) continue;

    let originalAmount: number;
    let direction: 'expense' | 'refund';
    let amountToken = '';

    if (idxDebit < 0 && idxCredit < 0 && idxAmount >= 0) {
      amountToken = row[idxAmount] ?? '';
      const val = parseStrictAmount(amountToken);
      if (val === null) continue;
      originalAmount = Math.abs(val);
      direction = val < 0 || CANADIAN_REFUND_REGEX.test(merchant) ? 'refund' : 'expense';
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
        // Treat credit on a credit-card statement as a merchant refund (bill payments filtered above)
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

    results.push({
      fingerprint: buildTransactionFingerprint({
        bank: 'td',
        date,
        originalAmount,
        originalCurrency: currency,
        direction,
        merchant,
      }),
      date,
      occurredAt: `${date}T12:00:00.000Z`,
      bank: 'td',
      cardLabel: TD_BANK_PROFILE.defaultCardLabel,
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

/**
 * Pure parser for TD Canada Visa / EasyWeb PDF statement text.
 */
export function parseTdPdfText(text: string, defaultCurrency = 'CAD'): UniformTransaction[] {
  return parseCanadianPdfText(TD_BANK_PROFILE, text, defaultCurrency);
}

/**
 * Pure parser for TD real-time webhooks:
 * 1. iOS 27 Wallet / Apple Pay Shortcut automation ({ source: "apple_pay", amount, currency, merchant, card, date })
 * 2. TD MySpend push notification forwarder ({ title, subtitle, body, message, text, receivedAt })
 */
export function parseTdWebhook(
  payload: Record<string, unknown>,
  source: IngestionSource,
  defaultCurrency = 'CAD',
  timezone?: string,
): UniformTransaction[] {
  return parseCanadianWebhook(TD_BANK_PROFILE, payload, source, defaultCurrency, timezone);
}

/**
 * Single clean uniform parsing entrypoint for the TD Canada strategy.
 */
export function parseTdToUniform(
  raw: TdRawData,
  defaultCurrency = 'CAD',
): UniformTransaction[] {
  if (!isPlainRecord(raw)) return [];

  switch (raw.kind) {
    case 'plaid_sync':
      return parseTdPlaidTransactions(raw.transactions, raw.accounts, defaultCurrency);
    case 'csv_text':
      return parseTdCsvText(raw.text, defaultCurrency);
    case 'pdf_text':
      return parseTdPdfText(raw.text, defaultCurrency);
    case 'webhook':
      return parseTdWebhook(raw.payload, raw.source, defaultCurrency, raw.timezone);
    default:
      return [];
  }
}
