import type { AccountBase, Transaction as PlaidTransaction } from 'plaid';
import { categorizeMerchant } from '../categorize.js';
import { buildTransactionFingerprint } from '../fingerprint.js';
import { parseCsvRows } from '../parsers/csv.js';
import {
  CURRENCY_CODE_PATTERN,
  DECLINED_ALERT_REGEX,
  detectCurrencyFromToken,
  extractCardLabelFromMessage,
  extractNotificationMerchant,
  extractPrimaryNotificationAmount,
  formatValidatedDate,
  getOwnProperty,
  getOwnString,
  isPlainRecord,
  isValidIsoCurrency,
  joinNotificationFields,
  MAX_TRANSACTION_AMOUNT,
  monthNameToNumber,
  normalizeCurrency,
  parseSafeIsoDateTime,
  parseStrictAmount,
  resolveWebhookTimestamp,
  sanitizeCardLabel,
  sanitizeMerchant,
  sanitizeOptionalString,
} from '../parsers/normalize.js';
import { UnsupportedCurrencyError } from '../../fx/converter.js';
import type { IngestionSource, UniformTransaction } from '../../types/transaction.js';

export type TdRawData =
  | {
      kind: 'plaid_sync';
      transactions: PlaidTransaction[];
      accounts: AccountBase[];
    }
  | { kind: 'csv_text'; filename: string; text: string }
  | { kind: 'pdf_text'; filename: string; text: string }
  | { kind: 'webhook'; source: IngestionSource; payload: Record<string, unknown>; timezone?: string };

const TD_FALLBACK_MERCHANT = 'TD Card Purchase';
const TD_PLAID_FALLBACK_MERCHANT = 'TD Transaction';
const TD_DEFAULT_CARD = 'TD Visa';

const TD_OTP_REGEX =
  /\b(otp|one[- ]time\s+(?:password|passcode|code)|verification\s+code|security\s+code|login\s+code|2fa\s+code|auth(?:entication)?\s+code)\b/i;
const TD_REFUND_REGEX = /\b(refund(?:ed)?|reversal|reversed|credit\s+issued|returned|chargeback)\b/i;
const TD_NON_EXPENSE_REGEX =
  /\b(payment\s+received|bill\s+payment|e-?transfer\s+received|deposit\s+received|direct\s+deposit|payroll|salary)\b/i;

function parseTdDate(raw: string, fallbackYear = new Date().getUTCFullYear()): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s) return null;

  // YYYY-MM-DD or YYYY/MM/DD
  let m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:\b|$)/);
  if (m) {
    return formatValidatedDate(Number(m[1]), Number(m[2]), Number(m[3]));
  }

  // MM/DD/YYYY (common in TD EasyWeb CSV exports; fall back to DD/MM if first token > 12)
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\b|$)/);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    const [month, day] = a > 12 ? [b, a] : [a, b];
    return formatValidatedDate(Number(m[3]), month, day);
  }

  // MMM DD, YYYY or MMM DD YYYY
  m = s.match(/^([A-Za-z]{3,9})\s+(\d{1,2}),?\s+(\d{4})(?:\b|$)/);
  if (m) {
    const month = monthNameToNumber(m[1]!);
    if (month !== null) {
      return formatValidatedDate(Number(m[3]), month, Number(m[2]));
    }
  }

  // MMM DD (common in TD Visa PDF statements, e.g. "DEC 24")
  m = s.match(/^([A-Za-z]{3,9})\s+(\d{1,2})$/);
  if (m) {
    const month = monthNameToNumber(m[1]!);
    if (month !== null) {
      return formatValidatedDate(fallbackYear, month, Number(m[2]));
    }
  }

  return null;
}

function isCardBillPaymentOrTransfer(description: string): boolean {
  return /\b(payment\s*[-–]?\s*thank\s*you|td\s+(?:visa|credit\s+card)\s+payment|e-?transfer\s+received|interac\s+e-?transfer|credit\s+card\s+payment|autopay\s+payment|automatic\s+payment|pre-?authorized\s+payment|online\s+banking\s+payment|bill\s+payment|balance\s+transfer|tfr-?in|tfr-?fr)\b/i.test(
    description,
  );
}

function formatTdAccountLabel(account?: AccountBase): string {
  if (!account || typeof account !== 'object') return TD_DEFAULT_CARD;
  const rawName = sanitizeMerchant(account.name, '');
  if (!rawName) return TD_DEFAULT_CARD;
  const baseName = /^td\b/i.test(rawName) ? rawName : `TD ${rawName}`;
  const mask = sanitizeOptionalString(account.mask, 8);
  return sanitizeCardLabel(mask ? `${baseName} *${mask}` : baseName, TD_DEFAULT_CARD);
}

/**
 * Pure parser for Plaid /transactions/sync records into UniformTransaction[].
 * Deduplicates same-batch modified records (later entry wins) before filtering.
 */
export function parseTdPlaidTransactions(
  transactions: PlaidTransaction[],
  accounts: AccountBase[],
  defaultCurrency = 'CAD',
): UniformTransaction[] {
  if (!Array.isArray(transactions)) return [];

  const safeDefault = normalizeCurrency(defaultCurrency, 'CAD');
  const accountById = new Map<string, AccountBase>();
  if (Array.isArray(accounts)) {
    for (const acc of accounts) {
      if (acc && typeof acc === 'object' && typeof acc.account_id === 'string' && acc.account_id.trim()) {
        accountById.set(acc.account_id, acc);
      }
    }
  }

  // Collapse duplicate transaction_ids within a single added+modified batch, keeping the latest (modified) copy
  const latestById = new Map<string, PlaidTransaction>();
  const anonymousTxs: PlaidTransaction[] = [];
  for (const tx of transactions) {
    if (!tx || typeof tx !== 'object') continue;
    const txId = sanitizeOptionalString(tx.transaction_id, 128);
    if (txId) {
      latestById.set(txId, tx);
    } else {
      anonymousTxs.push(tx);
    }
  }
  const effectiveTxs = [...latestById.values(), ...anonymousTxs];

  const results: UniformTransaction[] = [];

  for (const tx of effectiveTxs) {
    // Skip pending authorizations; wait for settled transactions so amounts & FX are exact
    if (tx.pending) continue;

    // Plaid convention: positive = money out (expense), negative = money in (refund/payment)
    if (typeof tx.amount !== 'number' || !Number.isFinite(tx.amount) || tx.amount === 0 || Math.abs(tx.amount) > MAX_TRANSACTION_AMOUNT) {
      continue;
    }

    const rawMerchantName = sanitizeMerchant(tx.merchant_name, '');
    const rawTxName = sanitizeMerchant(tx.name, '');
    const merchant = rawMerchantName || rawTxName || TD_PLAID_FALLBACK_MERCHANT;

    // Check both merchant_name and full bank description so cleaned merchant_name cannot bypass bill-payment filter
    if (isCardBillPaymentOrTransfer(`${merchant} ${rawTxName}`)) continue;

    const isRefund = tx.amount < 0;
    const primaryCat =
      typeof tx.personal_finance_category?.primary === 'string'
        ? tx.personal_finance_category.primary.toUpperCase()
        : '';
    const detailedCat =
      typeof tx.personal_finance_category?.detailed === 'string'
        ? tx.personal_finance_category.detailed.toUpperCase()
        : '';

    if (
      isRefund &&
      (primaryCat.includes('TRANSFER') ||
        primaryCat.includes('LOAN_PAYMENTS') ||
        primaryCat.includes('INCOME'))
    ) {
      continue;
    }
    if (!isRefund && detailedCat.includes('CREDIT_CARD_PAYMENT')) {
      continue;
    }

    const authDate = typeof tx.authorized_date === 'string' ? parseTdDate(tx.authorized_date) : null;
    const postedDate = typeof tx.date === 'string' ? parseTdDate(tx.date) : null;
    const date = authDate ?? postedDate;
    if (!date) continue;

    const account = typeof tx.account_id === 'string' ? accountById.get(tx.account_id) : undefined;
    const cardLabel = formatTdAccountLabel(account);
    const rawCurrency =
      tx.iso_currency_code ?? tx.unofficial_currency_code ?? account?.balances?.iso_currency_code;
    if (typeof rawCurrency === 'string' && rawCurrency.trim() && !isValidIsoCurrency(rawCurrency)) {
      continue;
    }
    const currency = normalizeCurrency(rawCurrency, safeDefault);
    const occurredAt = parseSafeIsoDateTime(tx.authorized_datetime ?? tx.datetime, date);
    const originalAmount = Math.abs(tx.amount);
    const direction = isRefund ? 'refund' : 'expense';
    const externalId = sanitizeOptionalString(tx.transaction_id, 128);
    const notes = rawTxName && rawTxName !== merchant ? sanitizeOptionalString(rawTxName, 500) : undefined;

    results.push({
      fingerprint: buildTransactionFingerprint({
        bank: 'td',
        date,
        originalAmount,
        originalCurrency: currency,
        direction,
        merchant,
        externalId,
      }),
      externalId,
      date,
      occurredAt,
      bank: 'td',
      cardLabel,
      merchant,
      category: categorizeMerchant(merchant, primaryCat.replace(/_/g, ' ')),
      originalAmount,
      originalCurrency: currency,
      direction,
      source: 'plaid_sync',
      notes,
    });
  }

  return results;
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
    (c) => c.includes('date') || c.includes('description') || c.includes('debit') || c.includes('outflow'),
  );

  const header = hasHeader ? firstLower : [];
  const dataRows = hasHeader ? rows.slice(1) : rows;

  const idxDate = hasHeader ? header.findIndex((h) => h.includes('date')) : 0;
  const idxDesc = hasHeader
    ? header.findIndex((h) => h.includes('description') || h.includes('merchant') || h.includes('payee'))
    : 1;
  const idxDebit = hasHeader
    ? header.findIndex((h) => h.includes('debit') || h.includes('outflow') || h.includes('charge'))
    : 2;
  const idxCredit = hasHeader
    ? header.findIndex((h) => h.includes('credit') || h.includes('inflow'))
    : 3;
  const idxAmount = hasHeader ? header.findIndex((h) => h === 'amount') : -1;
  const idxCurrency = hasHeader ? header.findIndex((h) => h.includes('currency') || h === 'ccy') : -1;

  const results: UniformTransaction[] = [];

  for (const row of dataRows) {
    const date = parseTdDate(row[idxDate >= 0 ? idxDate : 0] ?? '');
    if (!date) continue;

    const merchant = sanitizeMerchant(row[idxDesc >= 0 ? idxDesc : 1], '');
    if (!merchant || isCardBillPaymentOrTransfer(merchant)) continue;

    let originalAmount: number;
    let direction: 'expense' | 'refund';
    let amountToken = '';

    if (idxDebit < 0 && idxCredit < 0 && idxAmount >= 0) {
      amountToken = row[idxAmount] ?? '';
      const val = parseStrictAmount(amountToken);
      if (val === null) continue;
      originalAmount = Math.abs(val);
      direction = val < 0 || TD_REFUND_REGEX.test(merchant) ? 'refund' : 'expense';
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
      cardLabel: TD_DEFAULT_CARD,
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

function detectTdStatementPeriod(text: string): { year: number; month: number | null } {
  const monthYearMatch = text.match(
    /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(?:\d{1,2},?\s+)?(20\d{2})\b/i,
  );
  if (monthYearMatch?.[1] && monthYearMatch[2]) {
    const month = monthNameToNumber(monthYearMatch[1]);
    return { year: Number(monthYearMatch[2]), month };
  }

  const yearMatch = text.match(/\b(20\d{2})\b/);
  return {
    year: yearMatch ? Number(yearMatch[1]) : new Date().getUTCFullYear(),
    month: null,
  };
}

/**
 * Pure parser for TD Canada Visa / EasyWeb PDF statement text.
 */
export function parseTdPdfText(text: string, defaultCurrency = 'CAD'): UniformTransaction[] {
  if (typeof text !== 'string' || !text.trim()) return [];

  const safeDefault = normalizeCurrency(defaultCurrency, 'CAD');
  const period = detectTdStatementPeriod(text);

  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const results: UniformTransaction[] = [];

  // Matches: "DEC 24 DEC 25 TIM HORTONS #1234 TORONTO ON $6.45" or "2026-12-24 TIM HORTONS USD 6.45 CR"
  const tdRowRegex = new RegExp(
    `^([A-Za-z]{3}\\s+\\d{1,2}|\\d{4}-\\d{2}-\\d{2})(?:\\s+[A-Za-z]{3}\\s+\\d{1,2})?\\s+(.+?)\\s+(-?(?:(?:${CURRENCY_CODE_PATTERN})\\s*)?(?:CA\\$|US\\$|\\$)?\\s*(?:\\d{1,3}(?:,\\d{3})+|\\d+)\\.\\d{2})(\\s*CR)?$`,
    'i',
  );

  for (const line of lines) {
    const match = line.match(tdRowRegex);
    if (!match) continue;

    const rawDate = match[1]!;
    let rowYear = period.year;
    const monthOnly = rawDate.match(/^([A-Za-z]{3})\s+\d{1,2}$/);
    if (monthOnly && period.month !== null) {
      const rowMonth = monthNameToNumber(monthOnly[1]!);
      // Handle Dec transactions appearing on a Jan statement
      if (rowMonth !== null && rowMonth > period.month + 1) {
        rowYear = period.year - 1;
      }
    }

    const date = parseTdDate(rawDate, rowYear);
    if (!date) continue;

    const merchant = sanitizeMerchant(match[2], '');
    if (!merchant || isCardBillPaymentOrTransfer(merchant)) continue;
    if (/^(previous|new|total|opening|closing)\s+balance/i.test(merchant)) continue;

    const rawAmountToken = match[3]!.trim();
    const amount = parseStrictAmount(rawAmountToken);
    if (amount === null) continue;

    const currency = detectCurrencyFromToken(rawAmountToken, safeDefault, true);
    const isCredit = Boolean(match[4]) || amount < 0;
    const originalAmount = Math.abs(amount);
    const direction = isCredit ? 'refund' : 'expense';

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
      cardLabel: TD_DEFAULT_CARD,
      merchant,
      category: categorizeMerchant(merchant),
      originalAmount,
      originalCurrency: currency,
      direction,
      source: 'pdf_statement',
    });
  }

  return results;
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
  if (!isPlainRecord(payload)) return [];

  const safeDefault = normalizeCurrency(defaultCurrency, 'CAD');
  const timestamp = resolveWebhookTimestamp(payload, parseTdDate, timezone);
  if (!timestamp) return [];
  const { date, occurredAt } = timestamp;

  const rawAmountProp = getOwnProperty(payload, 'amount');
  const hasStructuredAmount =
    typeof rawAmountProp === 'number' ||
    (typeof rawAmountProp === 'string' && rawAmountProp.trim().length > 0);
  if (hasStructuredAmount) {
    const parsedAmount = parseStrictAmount(rawAmountProp);
    if (parsedAmount === null) return [];

    const merchant = sanitizeMerchant(getOwnString(payload, 'merchant'), TD_FALLBACK_MERCHANT);
    const rawCurrency = getOwnString(payload, 'currency')?.trim();
    if (rawCurrency && !isValidIsoCurrency(rawCurrency)) {
      throw new UnsupportedCurrencyError(rawCurrency);
    }
    const currency = rawCurrency
      ? rawCurrency.toUpperCase()
      : typeof rawAmountProp === 'string'
        ? detectCurrencyFromToken(rawAmountProp, safeDefault, true)
        : safeDefault;
    const cardLabel = sanitizeCardLabel(
      getOwnString(payload, 'card') ??
        getOwnString(payload, 'cardLabel') ??
        getOwnString(payload, 'cardName'),
      TD_DEFAULT_CARD,
    );
    const direction = getOwnProperty(payload, 'direction') === 'refund' ? 'refund' : 'expense';
    const originalAmount = Math.abs(parsedAmount);
    const externalId = sanitizeOptionalString(
      getOwnString(payload, 'externalId') ??
        getOwnString(payload, 'reference') ??
        getOwnString(payload, 'ref'),
      128,
    );
    const notes = sanitizeOptionalString(getOwnString(payload, 'notes'), 500);

    return [
      {
        fingerprint: buildTransactionFingerprint({
          bank: 'td',
          date,
          originalAmount,
          originalCurrency: currency,
          direction,
          merchant,
          externalId,
        }),
        externalId,
        date,
        occurredAt,
        bank: 'td',
        cardLabel,
        merchant,
        category: categorizeMerchant(merchant),
        originalAmount,
        originalCurrency: currency,
        direction,
        source,
        notes,
      },
    ];
  }

  // Raw TD / TD MySpend push notification text (supports iOS 27 title, subtitle, body, message, text)
  const rawMessage = joinNotificationFields(payload);
  if (!rawMessage) return [];
  if (TD_OTP_REGEX.test(rawMessage) || DECLINED_ALERT_REGEX.test(rawMessage)) return [];

  const isRefund = TD_REFUND_REGEX.test(rawMessage);
  if (!isRefund && TD_NON_EXPENSE_REGEX.test(rawMessage)) {
    return [];
  }

  const amountInfo = extractPrimaryNotificationAmount(rawMessage, safeDefault, true);
  if (!amountInfo) return [];

  const merchant = sanitizeMerchant(
    extractNotificationMerchant(rawMessage, isRefund, TD_FALLBACK_MERCHANT),
    TD_FALLBACK_MERCHANT,
  );
  const cardLabel = extractCardLabelFromMessage(rawMessage, 'TD', TD_DEFAULT_CARD);
  const direction = isRefund ? 'refund' : 'expense';

  return [
    {
      fingerprint: buildTransactionFingerprint({
        bank: 'td',
        date,
        originalAmount: amountInfo.amount,
        originalCurrency: amountInfo.currency,
        direction,
        merchant,
      }),
      date,
      occurredAt,
      bank: 'td',
      cardLabel,
      merchant,
      category: categorizeMerchant(merchant),
      originalAmount: amountInfo.amount,
      originalCurrency: amountInfo.currency,
      direction,
      source,
      notes: sanitizeOptionalString(rawMessage, 500),
    },
  ];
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
