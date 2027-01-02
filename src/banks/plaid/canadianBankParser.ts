import type { AccountBase, Transaction as PlaidTransaction } from 'plaid';
import { UnsupportedCurrencyError } from '../../fx/converter.js';
import type { IngestionSource, UniformTransaction } from '../../types/transaction.js';
import { categorizeMerchant } from '../categorize.js';
import { buildTransactionFingerprint } from '../fingerprint.js';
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

export type CanadianBankCode = 'td' | 'bmo' | 'rbc';

export type CanadianBankRawData =
  | {
      kind: 'plaid_sync';
      transactions: PlaidTransaction[];
      accounts: AccountBase[];
    }
  | { kind: 'csv_text'; filename: string; text: string }
  | { kind: 'pdf_text'; filename: string; text: string }
  | { kind: 'webhook'; source: IngestionSource; payload: Record<string, unknown>; timezone?: string };

export interface CanadianBankProfile {
  bankCode: CanadianBankCode;
  bankPrefix: 'TD' | 'BMO' | 'RBC';
  defaultCardLabel: string;
  fallbackMerchant: string;
  plaidFallbackMerchant: string;
  extraBillPaymentRegex?: RegExp;
}

export const CANADIAN_OTP_REGEX =
  /\b(otp|one[- ]time\s+(?:password|passcode|code)|verification\s+code|security\s+code|login\s+code|2fa\s+code|auth(?:entication)?\s+code)\b/i;

export const CANADIAN_REFUND_REGEX =
  /\b(refund(?:ed)?|reversal|reversed|credit\s+issued|returned|chargeback)\b/i;

export const CANADIAN_NON_EXPENSE_REGEX =
  /\b(payment\s+received|bill\s+payment|e-?transfer\s+received|deposit\s+received|direct\s+deposit|payroll|salary)\b/i;

const CANADIAN_BILL_PAYMENT_REGEX =
  /\b(payment\s*[-–]?\s*thank\s*you|paiement\s*[-–]?\s*merci|payment\s+received\s*[-–]?\s*thank\s*you|paiement\s+recu|(?:td|bmo|rbc)\s+(?:visa|mastercard|credit\s+card)\s+payment|e-?transfer\s+received|interac\s+e-?transfer|credit\s+card\s+payment|autopay\s+payment|automatic\s+payment|pre-?authorized\s+payment|online\s+banking\s+payment|telephone\s+banking\s+payment|bill\s+payment|balance\s+transfer|tfr-?in|tfr-?fr)\b/i;

export function parseCanadianDate(
  raw: string,
  fallbackYear = new Date().getUTCFullYear(),
): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s) return null;

  // YYYY-MM-DD or YYYY/MM/DD
  let m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:\b|$)/);
  if (m) {
    return formatValidatedDate(Number(m[1]), Number(m[2]), Number(m[3]));
  }

  // YYYYMMDD (common in BMO CSV statement exports)
  m = s.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (m) {
    return formatValidatedDate(Number(m[1]), Number(m[2]), Number(m[3]));
  }

  // MM/DD/YYYY (common in TD and RBC CSV exports; fall back to DD/MM if first token > 12)
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\b|$)/);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    const [month, day] = a > 12 ? [b, a] : [a, b];
    return formatValidatedDate(Number(m[3]), month, day);
  }

  // MMM DD, YYYY / MMM. DD, YYYY / MMM DD YYYY
  m = s.match(/^([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})(?:\b|$)/);
  if (m) {
    const month = monthNameToNumber(m[1]!);
    if (month !== null) {
      return formatValidatedDate(Number(m[3]), month, Number(m[2]));
    }
  }

  // DD MMM YYYY or DD-MMM-YYYY
  m = s.match(/^(\d{1,2})[\s-]+([A-Za-z]{3,9})\.?[\s-]+(\d{4})(?:\b|$)/);
  if (m) {
    const month = monthNameToNumber(m[2]!);
    if (month !== null) {
      return formatValidatedDate(Number(m[3]), month, Number(m[1]));
    }
  }

  // MMM DD or MMM. DD (common in Canadian credit card PDF statements, e.g. "DEC 24" or "Dec. 24")
  m = s.match(/^([A-Za-z]{3,9})\.?\s+(\d{1,2})$/);
  if (m) {
    const month = monthNameToNumber(m[1]!);
    if (month !== null) {
      return formatValidatedDate(fallbackYear, month, Number(m[2]));
    }
  }

  return null;
}

export function isCanadianCardBillPaymentOrTransfer(
  description: string,
  extraRegex?: RegExp,
): boolean {
  if (CANADIAN_BILL_PAYMENT_REGEX.test(description)) return true;
  return extraRegex ? extraRegex.test(description) : false;
}

export function formatCanadianAccountLabel(
  profile: CanadianBankProfile,
  account?: AccountBase,
): string {
  if (!account || typeof account !== 'object') return profile.defaultCardLabel;
  const rawName = sanitizeMerchant(account.name, '');
  if (!rawName) return profile.defaultCardLabel;
  const prefixPattern = new RegExp(`^${profile.bankPrefix}\\b`, 'i');
  const baseName = prefixPattern.test(rawName) ? rawName : `${profile.bankPrefix} ${rawName}`;
  const mask = sanitizeOptionalString(account.mask, 8);
  return sanitizeCardLabel(mask ? `${baseName} *${mask}` : baseName, profile.defaultCardLabel);
}

/**
 * Pure parser for Plaid /transactions/sync records into UniformTransaction[].
 * Deduplicates same-batch modified records (later entry wins) before filtering.
 */
export function parseCanadianPlaidTransactions(
  profile: CanadianBankProfile,
  transactions: PlaidTransaction[],
  accounts: AccountBase[],
  defaultCurrency = 'CAD',
): UniformTransaction[] {
  if (!Array.isArray(transactions)) return [];

  const safeDefault = normalizeCurrency(defaultCurrency, 'CAD');
  const accountById = new Map<string, AccountBase>();
  if (Array.isArray(accounts)) {
    for (const acc of accounts) {
      if (
        acc &&
        typeof acc === 'object' &&
        typeof acc.account_id === 'string' &&
        acc.account_id.trim()
      ) {
        accountById.set(acc.account_id, acc);
      }
    }
  }

  // Collapse duplicate transaction_ids within a single added+modified batch, keeping the latest copy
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
    if (
      typeof tx.amount !== 'number' ||
      !Number.isFinite(tx.amount) ||
      tx.amount === 0 ||
      Math.abs(tx.amount) > MAX_TRANSACTION_AMOUNT
    ) {
      continue;
    }

    const rawMerchantName = sanitizeMerchant(tx.merchant_name, '');
    const rawTxName = sanitizeMerchant(tx.name, '');
    const merchant = rawMerchantName || rawTxName || profile.plaidFallbackMerchant;

    if (isCanadianCardBillPaymentOrTransfer(`${merchant} ${rawTxName}`, profile.extraBillPaymentRegex)) {
      continue;
    }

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

    const authDate =
      typeof tx.authorized_date === 'string' ? parseCanadianDate(tx.authorized_date) : null;
    const postedDate = typeof tx.date === 'string' ? parseCanadianDate(tx.date) : null;
    const date = authDate ?? postedDate;
    if (!date) continue;

    const account = typeof tx.account_id === 'string' ? accountById.get(tx.account_id) : undefined;
    const cardLabel = formatCanadianAccountLabel(profile, account);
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
    const notes =
      rawTxName && rawTxName !== merchant ? sanitizeOptionalString(rawTxName, 500) : undefined;

    results.push({
      fingerprint: buildTransactionFingerprint({
        bank: profile.bankCode,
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
      bank: profile.bankCode,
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

export function detectCanadianStatementPeriod(text: string): { year: number; month: number | null } {
  const monthYearMatch = text.match(
    /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+(?:\d{1,2},?\s+)?(20\d{2})\b/i,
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
 * Pure parser for Canadian credit card / banking PDF statement text (TD, BMO, RBC).
 */
export function parseCanadianPdfText(
  profile: CanadianBankProfile,
  text: string,
  defaultCurrency = 'CAD',
): UniformTransaction[] {
  if (typeof text !== 'string' || !text.trim()) return [];

  const safeDefault = normalizeCurrency(defaultCurrency, 'CAD');
  const period = detectCanadianStatementPeriod(text);

  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const results: UniformTransaction[] = [];

  // Matches e.g. "DEC 24 DEC 25 TIM HORTONS #1234 TORONTO ON $6.45", "Dec. 24 Dec. 25 METRO 24.50 CR",
  // or "2026-12-24 TIM HORTONS USD 6.45 CR"
  const rowRegex = new RegExp(
    `^([A-Za-z]{3}\\.?\\s+\\d{1,2}|\\d{4}-\\d{2}-\\d{2})(?:\\s+[A-Za-z]{3}\\.?\\s+\\d{1,2})?\\s+(.+?)\\s+(-?(?:(?:${CURRENCY_CODE_PATTERN})\\s*)?(?:CA\\$|US\\$|\\$)?\\s*(?:\\d{1,3}(?:,\\d{3})+|\\d+)\\.\\d{2})(\\s*CR)?$`,
    'i',
  );

  for (const line of lines) {
    const match = line.match(rowRegex);
    if (!match) continue;

    const rawDate = match[1]!;
    let rowYear = period.year;
    const monthOnly = rawDate.match(/^([A-Za-z]{3})\.?\s+\d{1,2}$/);
    if (monthOnly && period.month !== null) {
      const rowMonth = monthNameToNumber(monthOnly[1]!);
      // Handle Dec transactions appearing on a Jan statement
      if (rowMonth !== null && rowMonth > period.month + 1) {
        rowYear = period.year - 1;
      }
    }

    const date = parseCanadianDate(rawDate, rowYear);
    if (!date) continue;

    const merchant = sanitizeMerchant(match[2], '');
    if (!merchant || isCanadianCardBillPaymentOrTransfer(merchant, profile.extraBillPaymentRegex)) {
      continue;
    }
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
        bank: profile.bankCode,
        date,
        originalAmount,
        originalCurrency: currency,
        direction,
        merchant,
      }),
      date,
      occurredAt: `${date}T12:00:00.000Z`,
      bank: profile.bankCode,
      cardLabel: profile.defaultCardLabel,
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
 * Pure parser for Canadian bank real-time webhooks:
 * 1. iOS Wallet / Apple Pay Shortcut automation ({ source: "apple_pay", amount, currency, merchant, card, date })
 * 2. Bank push notification forwarder ({ title, subtitle, body, message, text, receivedAt })
 */
export function parseCanadianWebhook(
  profile: CanadianBankProfile,
  payload: Record<string, unknown>,
  source: IngestionSource,
  defaultCurrency = 'CAD',
  timezone?: string,
): UniformTransaction[] {
  if (!isPlainRecord(payload)) return [];

  const safeDefault = normalizeCurrency(defaultCurrency, 'CAD');
  const timestamp = resolveWebhookTimestamp(payload, parseCanadianDate, timezone);
  if (!timestamp) return [];
  const { date, occurredAt } = timestamp;

  const rawAmountProp = getOwnProperty(payload, 'amount');
  const hasStructuredAmount =
    typeof rawAmountProp === 'number' ||
    (typeof rawAmountProp === 'string' && rawAmountProp.trim().length > 0);
  if (hasStructuredAmount) {
    const parsedAmount = parseStrictAmount(rawAmountProp);
    if (parsedAmount === null) return [];

    const merchant = sanitizeMerchant(getOwnString(payload, 'merchant'), profile.fallbackMerchant);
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
      profile.defaultCardLabel,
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
          bank: profile.bankCode,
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
        bank: profile.bankCode,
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

  // Raw bank push notification text (supports iOS title, subtitle, body, message, text)
  const rawMessage = joinNotificationFields(payload);
  if (!rawMessage) return [];
  if (CANADIAN_OTP_REGEX.test(rawMessage) || DECLINED_ALERT_REGEX.test(rawMessage)) return [];

  const isRefund = CANADIAN_REFUND_REGEX.test(rawMessage);
  if (!isRefund && CANADIAN_NON_EXPENSE_REGEX.test(rawMessage)) {
    return [];
  }

  const amountInfo = extractPrimaryNotificationAmount(rawMessage, safeDefault, true);
  if (!amountInfo) return [];

  const merchant = sanitizeMerchant(
    extractNotificationMerchant(rawMessage, isRefund, profile.fallbackMerchant),
    profile.fallbackMerchant,
  );
  const cardLabel = extractCardLabelFromMessage(
    rawMessage,
    profile.bankPrefix,
    profile.defaultCardLabel,
  );
  const direction = isRefund ? 'refund' : 'expense';

  return [
    {
      fingerprint: buildTransactionFingerprint({
        bank: profile.bankCode,
        date,
        originalAmount: amountInfo.amount,
        originalCurrency: amountInfo.currency,
        direction,
        merchant,
      }),
      date,
      occurredAt,
      bank: profile.bankCode,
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

export function extractMaskedLast4(raw: string | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.replace(/^'+|'+$/g, '').trim();
  const match = cleaned.match(/(\d{4})$/);
  return match?.[1] ?? null;
}
