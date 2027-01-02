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

export type RbcRawData = CanadianBankRawData;

export const RBC_BANK_PROFILE: CanadianBankProfile = {
  bankCode: 'rbc',
  bankPrefix: 'RBC',
  defaultCardLabel: 'RBC Visa',
  fallbackMerchant: 'RBC Card Purchase',
  plaidFallbackMerchant: 'RBC Transaction',
};

export function parseRbcPlaidTransactions(
  transactions: PlaidTransaction[],
  accounts: AccountBase[],
  defaultCurrency = 'CAD',
): UniformTransaction[] {
  return parseCanadianPlaidTransactions(RBC_BANK_PROFILE, transactions, accounts, defaultCurrency);
}

function buildRbcCardLabel(accountType: string, accountNumber: string): string {
  const cleanType = sanitizeMerchant(accountType, '');
  const last4 = extractMaskedLast4(accountNumber);
  const base = cleanType
    ? /^rbc\b/i.test(cleanType)
      ? cleanType
      : `RBC ${cleanType}`
    : RBC_BANK_PROFILE.defaultCardLabel;
  return sanitizeCardLabel(last4 ? `${base} *${last4}` : base, RBC_BANK_PROFILE.defaultCardLabel);
}

/**
 * Pure parser for RBC Online Banking CSV statement exports.
 * Supports:
 * 1. Standard RBC CSV (`Account Type,Account Number,Transaction Date,Cheque Number,Description 1,Description 2,CAD$,USD$`)
 *    where outflows/expenses are negative and refunds/inflows are positive.
 * 2. Generic Debit/Credit or single Amount CSVs.
 */
export function parseRbcCsvText(text: string, defaultCurrency = 'CAD'): UniformTransaction[] {
  if (typeof text !== 'string' || !text.trim()) return [];

  const safeDefault = normalizeCurrency(defaultCurrency, 'CAD');
  const rows = parseCsvRows(text);
  if (rows.length === 0) return [];

  const firstLower = rows[0]!.map((c) => c.trim().toLowerCase());
  const hasHeader = firstLower.some(
    (c) =>
      c.includes('date') ||
      c.includes('description') ||
      c.includes('debit') ||
      c === 'cad$' ||
      c === 'usd$',
  );

  const header = hasHeader ? firstLower : [];
  const dataRows = hasHeader ? rows.slice(1) : rows;

  const idxDate = hasHeader ? header.findIndex((h) => h.includes('date')) : 0;
  const idxAcctType = hasHeader ? header.findIndex((h) => h.includes('account type')) : -1;
  const idxAcctNum = hasHeader ? header.findIndex((h) => h.includes('account number')) : -1;
  const idxDesc1 = hasHeader ? header.findIndex((h) => h === 'description 1') : -1;
  const idxDesc2 = hasHeader ? header.findIndex((h) => h === 'description 2') : -1;
  const idxDesc =
    idxDesc1 >= 0
      ? idxDesc1
      : hasHeader
        ? header.findIndex(
            (h) => h.includes('description') || h.includes('merchant') || h.includes('payee'),
          )
        : 1;
  const idxCad = hasHeader ? header.findIndex((h) => h === 'cad$' || h === 'cad') : -1;
  const idxUsd = hasHeader ? header.findIndex((h) => h === 'usd$' || h === 'usd') : -1;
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

    const primaryDesc = (row[idxDesc >= 0 ? idxDesc : 1] ?? '').trim();
    const secondaryDesc = idxDesc2 >= 0 ? (row[idxDesc2] ?? '').trim() : '';
    const combinedDesc =
      primaryDesc && secondaryDesc && !primaryDesc.toLowerCase().includes(secondaryDesc.toLowerCase())
        ? `${primaryDesc} ${secondaryDesc}`
        : primaryDesc || secondaryDesc;

    const merchant = sanitizeMerchant(combinedDesc, '');
    if (!merchant || isCanadianCardBillPaymentOrTransfer(merchant)) continue;

    const acctType = idxAcctType >= 0 ? (row[idxAcctType] ?? '').trim() : '';
    const acctNum = idxAcctNum >= 0 ? (row[idxAcctNum] ?? '').trim() : '';
    const isDepositAccount = /\b(chequing|checking|savings|day\s+to\s+day)\b/i.test(acctType);

    let originalAmount: number;
    let direction: 'expense' | 'refund';
    let currency = safeDefault;
    let amountToken = '';

    if (idxCad >= 0 || idxUsd >= 0) {
      const cadToken = idxCad >= 0 ? (row[idxCad] ?? '').trim() : '';
      const usdToken = idxUsd >= 0 ? (row[idxUsd] ?? '').trim() : '';
      const cadVal = cadToken ? parseStrictAmount(cadToken) : null;
      const usdVal = usdToken ? parseStrictAmount(usdToken) : null;

      let signedVal: number;
      if (cadVal !== null) {
        signedVal = cadVal;
        currency = 'CAD';
        amountToken = cadToken;
      } else if (usdVal !== null) {
        signedVal = usdVal;
        currency = 'USD';
        amountToken = usdToken;
      } else {
        continue;
      }

      // RBC CSV exports encode expenses/purchases as negative and credits/refunds as positive
      if (signedVal < 0) {
        direction = 'expense';
      } else {
        if (
          isDepositAccount &&
          !CANADIAN_REFUND_REGEX.test(merchant) &&
          CANADIAN_NON_EXPENSE_REGEX.test(merchant)
        ) {
          continue;
        }
        direction = 'refund';
      }
      originalAmount = Math.abs(signedVal);
    } else if (idxDebit < 0 && idxCredit < 0 && idxAmount >= 0) {
      amountToken = row[idxAmount] ?? '';
      const val = parseStrictAmount(amountToken);
      if (val === null) continue;
      originalAmount = Math.abs(val);
      direction = val < 0 || CANADIAN_REFUND_REGEX.test(merchant) ? 'refund' : 'expense';

      const currencyCell = idxCurrency >= 0 ? (row[idxCurrency] ?? '').trim() : '';
      if (currencyCell && !isValidIsoCurrency(currencyCell)) {
        continue;
      }
      currency = currencyCell
        ? currencyCell.toUpperCase()
        : detectCurrencyFromToken(amountToken, safeDefault, true);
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

      const currencyCell = idxCurrency >= 0 ? (row[idxCurrency] ?? '').trim() : '';
      if (currencyCell && !isValidIsoCurrency(currencyCell)) {
        continue;
      }
      currency = currencyCell
        ? currencyCell.toUpperCase()
        : detectCurrencyFromToken(amountToken, safeDefault, true);
    }

    const cardLabel =
      acctType || acctNum
        ? buildRbcCardLabel(acctType, acctNum)
        : RBC_BANK_PROFILE.defaultCardLabel;

    results.push({
      fingerprint: buildTransactionFingerprint({
        bank: 'rbc',
        date,
        originalAmount,
        originalCurrency: currency,
        direction,
        merchant,
      }),
      date,
      occurredAt: `${date}T12:00:00.000Z`,
      bank: 'rbc',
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

export function parseRbcPdfText(text: string, defaultCurrency = 'CAD'): UniformTransaction[] {
  return parseCanadianPdfText(RBC_BANK_PROFILE, text, defaultCurrency);
}

export function parseRbcWebhook(
  payload: Record<string, unknown>,
  source: IngestionSource,
  defaultCurrency = 'CAD',
  timezone?: string,
): UniformTransaction[] {
  return parseCanadianWebhook(RBC_BANK_PROFILE, payload, source, defaultCurrency, timezone);
}

export function parseRbcToUniform(
  raw: RbcRawData,
  defaultCurrency = 'CAD',
): UniformTransaction[] {
  if (!isPlainRecord(raw)) return [];

  switch (raw.kind) {
    case 'plaid_sync':
      return parseRbcPlaidTransactions(raw.transactions, raw.accounts, defaultCurrency);
    case 'csv_text':
      return parseRbcCsvText(raw.text, defaultCurrency);
    case 'pdf_text':
      return parseRbcPdfText(raw.text, defaultCurrency);
    case 'webhook':
      return parseRbcWebhook(raw.payload, raw.source, defaultCurrency, raw.timezone);
    default:
      return [];
  }
}
