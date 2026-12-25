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
  monthNameToNumber,
  normalizeCurrency,
  parseStrictAmount,
  resolveWebhookTimestamp,
  sanitizeCardLabel,
  sanitizeMerchant,
  sanitizeOptionalString,
} from '../parsers/normalize.js';
import { UnsupportedCurrencyError } from '../../fx/converter.js';
import type { UniformTransaction } from '../../types/transaction.js';

export type AbaRawData =
  | { kind: 'pdf_text'; filename: string; text: string }
  | { kind: 'csv_text'; filename: string; text: string }
  | { kind: 'webhook'; payload: Record<string, unknown>; timezone?: string };

const ABA_FALLBACK_MERCHANT = 'ABA Card Purchase';
const ABA_DEFAULT_CARD = 'ABA Visa';
const MAX_WRAPPED_PDF_LINES = 4;

const REFUND_REGEX = /\b(refund(?:ed)?|reversal|reversed|chargeback|cancelled\s+transaction|canceled\s+transaction)\b/i;
const OTP_REGEX =
  /\b(otp|one[- ]time\s+(?:password|passcode|code)|verification\s+code|security\s+code|login\s+code|2fa\s+code|auth(?:entication)?\s+code)\b/i;
const NON_EXPENSE_CREDIT_REGEX =
  /\b(salary|payroll|deposit(?:ed)?|received|credited|top\s*up|cash\s+in|funds?\s+received|transfer\s+from|interest\s+paid|dividend)\b/i;

function parseFlexibleDate(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s) return null;

  // YYYY-MM-DD or YYYY/MM/DD
  let m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:\b|$)/);
  if (m) {
    return formatValidatedDate(Number(m[1]), Number(m[2]), Number(m[3]));
  }

  // DD MMM YYYY, DD-MMM-26, or DD/MMM/YYYY
  m = s.match(/^(\d{1,2})[\s/-]([A-Za-z]{3,9})[\s/-](\d{2}|\d{4})(?:\b|$)/);
  if (m) {
    const month = monthNameToNumber(m[2]!);
    if (month !== null) {
      const year = m[3]!.length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
      return formatValidatedDate(year, month, Number(m[1]));
    }
  }

  // MMM DD, YYYY
  m = s.match(/^([A-Za-z]{3,9})\s+(\d{1,2}),?\s+(\d{4})(?:\b|$)/);
  if (m) {
    const month = monthNameToNumber(m[1]!);
    if (month !== null) {
      return formatValidatedDate(Number(m[3]), month, Number(m[2]));
    }
  }

  // DD/MM/YYYY, DD-MM-YYYY, or DD.MM.YYYY (Cambodia uses DD/MM/YYYY)
  m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})(?:\b|$)/);
  if (m) {
    return formatValidatedDate(Number(m[3]), Number(m[2]), Number(m[1]));
  }

  return null;
}

function cleanAbaMerchant(raw: string): string {
  return raw
    .replace(
      /^(POS\s+PURCHASE|VISA\s+(?:CARD\s+)?(?:PURCHASE|PAYMENT)|MASTERCARD\s+(?:CARD\s+)?(?:PURCHASE|PAYMENT)|CARD\s+PURCHASE|KHQR\s+PAYMENT|ABA\s+PAY\s+PAYMENT|QR\s+PAYMENT|FUNDS?\s+TRANSFERRED\s+TO|PAYMENT\s+TO)\s*[:-]?\s*/i,
      '',
    )
    .replace(/\s+/g, ' ')
    .trim();
}

const DATE_LINE_PREFIX_REGEX =
  /^(\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}[\s/-][A-Za-z]{3,9}[\s/-](?:\d{2}|\d{4})|\d{1,2}[/.-]\d{1,2}[/.-]\d{4})\s+/;

const AMOUNT_TOKEN_SOURCE = `[-+]?(?:(?:${CURRENCY_CODE_PATTERN})\\s*)?(?:CA\\$|US\\$|S\\$|[៛€£¥฿₫$])?\\s*(?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d{1,2})?(?:\\s*(?:${CURRENCY_CODE_PATTERN})|\\s*៛)?`;
const BALANCE_TOKEN_SOURCE = `[-+]?(?:(?:${CURRENCY_CODE_PATTERN})\\s*)?(?:CA\\$|US\\$|S\\$|[៛€£¥฿₫$])?\\s*(?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d{1,2})?(?:\\s*(?:${CURRENCY_CODE_PATTERN})|\\s*៛)?`;
const PDF_AMOUNT_END_REGEX = new RegExp(
  `\\s+(${AMOUNT_TOKEN_SOURCE})(?:\\s+${BALANCE_TOKEN_SOURCE})?\\s*$`,
  'i',
);

function detectStatementHeaderCurrency(text: string, fallback: string): string {
  const safeFallback = normalizeCurrency(fallback, 'USD');
  const explicit = text.match(
    new RegExp(`\\b(?:account\\s+)?currency\\s*[:-]\\s*(${CURRENCY_CODE_PATTERN})\\b`, 'i'),
  );
  if (explicit?.[1]) {
    return explicit[1].toUpperCase();
  }

  // Only inspect lines before the first dated transaction row, skipping FX rate footnotes
  const headerLines: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (DATE_LINE_PREFIX_REGEX.test(line)) break;
    if (/\b(?:exchange\s+rate|fx\s+rate|1\s+usd\s*=)\b/i.test(line)) continue;
    headerLines.push(line);
  }

  return detectCurrencyFromToken(headerLines.join(' '), safeFallback, false);
}

/**
 * Pure parser for ABA Bank PDF statement text into UniformTransaction[].
 */
export function parseAbaPdfText(text: string, defaultCurrency = 'USD'): UniformTransaction[] {
  if (typeof text !== 'string' || !text.trim()) return [];

  const safeDefault = normalizeCurrency(defaultCurrency, 'USD');
  const statementCurrency = detectStatementHeaderCurrency(text, safeDefault);
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  const transactions: UniformTransaction[] = [];
  const lineSplitRegex = new RegExp(`${DATE_LINE_PREFIX_REGEX.source}(.+)$`);

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const match = line.match(lineSplitRegex);
    if (!match) continue;

    const date = parseFlexibleDate(match[1]!);
    if (!date) continue;

    let rest = match[2]!;
    let wrapped = 0;

    // Collect wrapped description lines if the current line does not yet end with an amount token
    while (!PDF_AMOUNT_END_REGEX.test(rest) && wrapped < MAX_WRAPPED_PDF_LINES && i + 1 < lines.length) {
      const nextLine = lines[i + 1]!;
      if (DATE_LINE_PREFIX_REGEX.test(nextLine)) break;
      rest = `${rest} ${nextLine}`;
      i += 1;
      wrapped += 1;
    }

    const amountMatch = rest.match(new RegExp(`^(.+?)${PDF_AMOUNT_END_REGEX.source}`, 'i'));
    if (!amountMatch) continue;

    const rawDescription = amountMatch[1]!.trim();
    const rawAmountToken = amountMatch[2]!.trim();

    if (/^(opening|closing|brought\s+forward|carried\s+forward)\s+balance|total\s+(debit|credit|money)/i.test(rawDescription)) {
      continue;
    }

    const parsedNum = parseStrictAmount(rawAmountToken);
    if (parsedNum === null) continue;

    const isRefund = REFUND_REGEX.test(rawDescription);
    const isExplicitCredit =
      rawAmountToken.startsWith('+') || NON_EXPENSE_CREDIT_REGEX.test(rawDescription);

    if (isExplicitCredit && !isRefund) {
      continue;
    }

    // Read currency from the amount token only so merchant names like "EUR SHOP" cannot flip a USD row
    const currency = detectCurrencyFromToken(rawAmountToken, statementCurrency, true);
    const cleaned = cleanAbaMerchant(rawDescription);
    const merchant = sanitizeMerchant(cleaned || rawDescription, ABA_FALLBACK_MERCHANT);
    const originalAmount = Math.abs(parsedNum);
    const direction = isRefund ? 'refund' : 'expense';
    const notes = rawDescription !== merchant ? sanitizeOptionalString(rawDescription, 500) : undefined;

    transactions.push({
      fingerprint: buildTransactionFingerprint({
        bank: 'aba',
        date,
        originalAmount,
        originalCurrency: currency,
        direction,
        merchant,
      }),
      date,
      occurredAt: `${date}T12:00:00.000Z`,
      bank: 'aba',
      cardLabel: ABA_DEFAULT_CARD,
      merchant,
      category: categorizeMerchant(merchant),
      originalAmount,
      originalCurrency: currency,
      direction,
      source: 'pdf_statement',
      notes,
    });
  }

  return transactions;
}

/**
 * Pure parser for ABA CSV statements (ABA Business or exported statement CSV).
 */
export function parseAbaCsvText(text: string, defaultCurrency = 'USD'): UniformTransaction[] {
  if (typeof text !== 'string' || !text.trim()) return [];

  const safeDefault = normalizeCurrency(defaultCurrency, 'USD');
  const rows = parseCsvRows(text);
  if (rows.length === 0) return [];

  const firstRowLower = rows[0]!.map((c) => c.toLowerCase());
  const hasHeader = firstRowLower.some(
    (c) =>
      c.includes('date') ||
      c.includes('description') ||
      c.includes('detail') ||
      c.includes('money out') ||
      c.includes('debit'),
  );

  const header = hasHeader ? firstRowLower : [];
  const dataRows = hasHeader ? rows.slice(1) : rows;

  const idxDate = hasHeader ? header.findIndex((h) => h.includes('date')) : 0;
  const idxDesc = hasHeader
    ? header.findIndex(
        (h) => h.includes('detail') || h.includes('description') || h.includes('merchant'),
      )
    : 1;
  const idxDebit = hasHeader
    ? header.findIndex((h) => h.includes('money out') || h.includes('debit') || h.includes('withdrawal'))
    : 2;
  const idxCredit = hasHeader
    ? header.findIndex((h) => h.includes('money in') || h.includes('credit') || h.includes('deposit'))
    : 3;
  const idxAmount = hasHeader ? header.findIndex((h) => h === 'amount') : -1;
  const idxCurrency = hasHeader ? header.findIndex((h) => h.includes('currency') || h === 'ccy') : -1;
  const idxRef = hasHeader ? header.findIndex((h) => h.includes('ref') || h.includes('trx')) : -1;

  const transactions: UniformTransaction[] = [];

  for (const row of dataRows) {
    const rawDate = row[idxDate >= 0 ? idxDate : 0] ?? '';
    const date = parseFlexibleDate(rawDate);
    if (!date) continue;

    const rawDesc = row[idxDesc >= 0 ? idxDesc : 1] ?? '';
    const safeDesc = sanitizeMerchant(rawDesc, '');
    if (!safeDesc) continue;

    const isRefund = REFUND_REGEX.test(safeDesc);
    let amount: number | null = null;
    let direction: 'expense' | 'refund' = 'expense';
    let amountToken = '';

    if (idxAmount >= 0) {
      amountToken = row[idxAmount] ?? '';
      const val = parseStrictAmount(amountToken);
      if (val === null) continue;
      if (val > 0 && NON_EXPENSE_CREDIT_REGEX.test(safeDesc) && !isRefund) continue;
      amount = Math.abs(val);
      direction = isRefund ? 'refund' : 'expense';
    } else {
      const debitToken = idxDebit >= 0 ? (row[idxDebit] ?? '') : '';
      const creditToken = idxCredit >= 0 ? (row[idxCredit] ?? '') : '';
      const debitVal = debitToken ? parseStrictAmount(debitToken) : null;
      const creditVal = creditToken ? parseStrictAmount(creditToken) : null;

      if (debitVal !== null) {
        amount = Math.abs(debitVal);
        direction = 'expense';
        amountToken = debitToken;
      } else if (creditVal !== null && isRefund) {
        amount = Math.abs(creditVal);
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
    const cleaned = cleanAbaMerchant(safeDesc);
    const merchant = sanitizeMerchant(cleaned || safeDesc, ABA_FALLBACK_MERCHANT);
    const externalId = idxRef >= 0 ? sanitizeOptionalString(row[idxRef], 128) : undefined;
    const notes = safeDesc !== merchant ? sanitizeOptionalString(safeDesc, 500) : undefined;

    transactions.push({
      fingerprint: buildTransactionFingerprint({
        bank: 'aba',
        date,
        originalAmount: amount,
        originalCurrency: currency,
        direction,
        merchant,
        externalId,
      }),
      externalId,
      date,
      occurredAt: `${date}T12:00:00.000Z`,
      bank: 'aba',
      cardLabel: ABA_DEFAULT_CARD,
      merchant,
      category: categorizeMerchant(merchant),
      originalAmount: amount,
      originalCurrency: currency,
      direction,
      source: 'csv_statement',
      notes,
    });
  }

  return transactions;
}

/**
 * Pure parser for ABA push-notification or Shortcut webhooks.
 * Supports either structured JSON ({ amount, currency, merchant, date, card, direction, externalId })
 * or raw iOS 27 notification fields ({ title, subtitle, body, message, text, receivedAt }).
 */
export function parseAbaWebhook(
  payload: Record<string, unknown>,
  defaultCurrency = 'USD',
  timezone?: string,
): UniformTransaction[] {
  if (!isPlainRecord(payload)) return [];

  const safeDefault = normalizeCurrency(defaultCurrency, 'USD');
  const timestamp = resolveWebhookTimestamp(payload, parseFlexibleDate, timezone);
  if (!timestamp) return [];
  const { date, occurredAt } = timestamp;

  // Structured payload path (empty/whitespace string falls through to notification text if present)
  const rawAmountProp = getOwnProperty(payload, 'amount');
  const hasStructuredAmount =
    typeof rawAmountProp === 'number' ||
    (typeof rawAmountProp === 'string' && rawAmountProp.trim().length > 0);
  if (hasStructuredAmount) {
    const parsedAmount = parseStrictAmount(rawAmountProp);
    if (parsedAmount === null) return [];

    const rawMerchant = getOwnString(payload, 'merchant') ?? '';
    const merchant = sanitizeMerchant(cleanAbaMerchant(rawMerchant) || rawMerchant, ABA_FALLBACK_MERCHANT);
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
      getOwnString(payload, 'card') ?? getOwnString(payload, 'cardLabel'),
      ABA_DEFAULT_CARD,
    );
    const originalAmount = Math.abs(parsedAmount);
    const direction = getOwnProperty(payload, 'direction') === 'refund' ? 'refund' : 'expense';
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
          bank: 'aba',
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
        bank: 'aba',
        cardLabel,
        merchant,
        category: categorizeMerchant(merchant),
        originalAmount,
        originalCurrency: currency,
        direction,
        source: 'push_webhook',
        notes,
      },
    ];
  }

  // Raw ABA Mobile push notification text path (supports iOS 27 title, subtitle, body, message, text)
  const rawMessage = joinNotificationFields(payload);
  if (!rawMessage) return [];
  if (OTP_REGEX.test(rawMessage) || DECLINED_ALERT_REGEX.test(rawMessage)) return [];

  const isRefund = REFUND_REGEX.test(rawMessage);
  if (!isRefund && NON_EXPENSE_CREDIT_REGEX.test(rawMessage)) {
    return [];
  }

  // Extracts the primary (first) amount only, so "CAD 14.00 (USD 10.12)" yields CAD 14.00
  const amountInfo = extractPrimaryNotificationAmount(rawMessage, safeDefault, true);
  if (!amountInfo) return [];

  const rawMerchant = extractNotificationMerchant(rawMessage, isRefund, ABA_FALLBACK_MERCHANT);
  const merchant = sanitizeMerchant(cleanAbaMerchant(rawMerchant) || rawMerchant, ABA_FALLBACK_MERCHANT);
  const cardLabel = extractCardLabelFromMessage(rawMessage, 'ABA', ABA_DEFAULT_CARD);
  const direction = isRefund ? 'refund' : 'expense';

  return [
    {
      fingerprint: buildTransactionFingerprint({
        bank: 'aba',
        date,
        originalAmount: amountInfo.amount,
        originalCurrency: amountInfo.currency,
        direction,
        merchant,
      }),
      date,
      occurredAt,
      bank: 'aba',
      cardLabel,
      merchant,
      category: categorizeMerchant(merchant),
      originalAmount: amountInfo.amount,
      originalCurrency: amountInfo.currency,
      direction,
      source: 'push_webhook',
      notes: sanitizeOptionalString(rawMessage, 500),
    },
  ];
}

/**
 * Single clean uniform parsing entrypoint for the ABA Bank strategy.
 */
export function parseAbaToUniform(
  raw: AbaRawData,
  defaultCurrency = 'USD',
): UniformTransaction[] {
  if (!isPlainRecord(raw)) return [];

  switch (raw.kind) {
    case 'pdf_text':
      return parseAbaPdfText(raw.text, defaultCurrency);
    case 'csv_text':
      return parseAbaCsvText(raw.text, defaultCurrency);
    case 'webhook':
      return parseAbaWebhook(raw.payload, defaultCurrency, raw.timezone);
    default:
      return [];
  }
}
