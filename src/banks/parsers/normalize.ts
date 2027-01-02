/**
 * Shared pure validation, normalization, and text-extraction helpers for bank parsers.
 * All helpers avoid prototype lookups, reject invalid calendar dates and non-finite
 * amounts, and operate in linear time without backtracking-heavy regexes.
 */

export const MAX_TRANSACTION_AMOUNT = 1e12;
const MIN_YEAR = 1970;
const MAX_YEAR = 2100;
const MAX_NOTIFICATION_LENGTH = 2000;

const MONTH_MAP = new Map<string, number>([
  ['jan', 1],
  ['january', 1],
  ['feb', 2],
  ['february', 2],
  ['mar', 3],
  ['march', 3],
  ['apr', 4],
  ['april', 4],
  ['may', 5],
  ['jun', 6],
  ['june', 6],
  ['jul', 7],
  ['july', 7],
  ['aug', 8],
  ['august', 8],
  ['sep', 9],
  ['sept', 9],
  ['september', 9],
  ['oct', 10],
  ['october', 10],
  ['nov', 11],
  ['november', 11],
  ['dec', 12],
  ['december', 12],
]);

export const CURRENCY_CODE_PATTERN =
  'USD|KHR|CAD|EUR|GBP|THB|SGD|JPY|VND|AUD|NZD|HKD|CNY|KRW|MYR|PHP|IDR|CHF|INR|LAK|TWD|MXN|MMK';

export const CURRENCY_SYMBOL_TO_CODE: ReadonlyArray<readonly [RegExp, string]> = [
  [/CA\$/i, 'CAD'],
  [/US\$/i, 'USD'],
  [/S\$/i, 'SGD'],
  [/A\$/i, 'AUD'],
  [/HK\$/i, 'HKD'],
  [/NT\$/i, 'TWD'],
  [/៛/, 'KHR'],
  [/€/, 'EUR'],
  [/£/, 'GBP'],
  [/¥/, 'JPY'],
  [/฿/, 'THB'],
  [/₫/, 'VND'],
  [/\$/, 'USD'],
];

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function getOwnProperty(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

export function getOwnString(record: Record<string, unknown>, key: string): string | undefined {
  const value = getOwnProperty(record, key);
  return typeof value === 'string' ? value : undefined;
}

export function stripControlChars(text: string, collapseWhitespace = true): string {
  const withoutControls = text
    // Strip Unicode BiDi override/isolate marks while preserving Khmer and emoji ZWJ sequences
    .replace(/[\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ');
  if (!collapseWhitespace) return withoutControls.trim();
  return withoutControls.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
}

export function sanitizeOptionalString(value: unknown, maxLength = 500): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = stripControlChars(value, true).slice(0, maxLength).trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

export function sanitizeMerchant(raw: unknown, fallback: string, maxLength = 120): string {
  if (typeof raw !== 'string') return fallback;
  const cleaned = stripControlChars(raw, true).slice(0, maxLength).trim();
  return cleaned.length > 0 ? cleaned : fallback;
}

export function sanitizeCardLabel(raw: unknown, fallback: string, maxLength = 80): string {
  return sanitizeMerchant(raw, fallback, maxLength);
}

const VALID_ISO_CURRENCIES: ReadonlySet<string> = new Set(
  Intl.supportedValuesOf('currency').map((code) => code.toUpperCase()),
);

export function isValidIsoCurrency(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const upper = stripControlChars(raw, true).toUpperCase();
  return /^[A-Z]{3}$/.test(upper) && VALID_ISO_CURRENCIES.has(upper);
}

export function normalizeCurrency(raw: unknown, fallback: string): string {
  if (typeof raw === 'string') {
    const upper = stripControlChars(raw, true).toUpperCase();
    if (isValidIsoCurrency(upper)) {
      return upper;
    }
  }
  const safeFallback =
    typeof fallback === 'string' && isValidIsoCurrency(fallback)
      ? fallback.trim().toUpperCase()
      : 'USD';
  return safeFallback;
}

export function detectCurrencyFromToken(
  token: string,
  fallback: string,
  treatBareDollarAsFallback = false,
): string {
  const upper = token.toUpperCase();
  const codeMatch = upper.match(new RegExp(`\\b(${CURRENCY_CODE_PATTERN})\\b`));
  if (codeMatch?.[1]) {
    return codeMatch[1];
  }
  for (const [pattern, code] of CURRENCY_SYMBOL_TO_CODE) {
    if (treatBareDollarAsFallback && code === 'USD' && pattern.source === '\\$') {
      continue;
    }
    if (pattern.test(upper)) {
      return code;
    }
  }
  return normalizeCurrency(fallback, 'USD');
}

export function monthNameToNumber(raw: string): number | null {
  return MONTH_MAP.get(raw.trim().toLowerCase()) ?? null;
}

export function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return false;
  }
  if (year < MIN_YEAR || year > MAX_YEAR || month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

export function formatValidatedDate(year: number, month: number, day: number): string | null {
  if (!isValidCalendarDate(year, month, day)) return null;
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/**
 * Validates an ISO-like date prefix (YYYY-MM-DD or YYYY/MM/DD) inside a timestamp string
 * so V8's lenient Date.parse rollover (e.g. 2026-02-30 -> 2026-03-02) is rejected.
 */
function hasValidLeadingDateIfPresent(raw: string): boolean {
  const isoPrefix = raw.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:$|[^0-9])/);
  if (!isoPrefix) return true;
  return isValidCalendarDate(Number(isoPrefix[1]), Number(isoPrefix[2]), Number(isoPrefix[3]));
}

export function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone }).format(new Date(0));
    return true;
  } catch {
    return false;
  }
}

export function formatDateInTimezone(dt: Date, timeZone?: string): string {
  const tz = typeof timeZone === 'string' && timeZone.trim() ? timeZone.trim() : undefined;
  if (tz && isValidTimeZone(tz)) {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(dt);
    const year = parts.find((p) => p.type === 'year')?.value;
    const month = parts.find((p) => p.type === 'month')?.value;
    const day = parts.find((p) => p.type === 'day')?.value;
    if (year && month && day) {
      return `${year}-${month}-${day}`;
    }
  }
  return dt.toISOString().slice(0, 10);
}

export function resolveWebhookTimestamp(
  payload: Record<string, unknown>,
  parseDate: (raw: string) => string | null,
  timezone?: string,
): { date: string; occurredAt: string } | null {
  const rawReceivedAt = getOwnString(payload, 'receivedAt')?.trim();
  const rawDate = getOwnString(payload, 'date')?.trim();

  if (rawReceivedAt) {
    const normalizedInput = rawReceivedAt.replace(/\s+at\s+/i, ' ');
    if (hasValidLeadingDateIfPresent(normalizedInput)) {
      const parsedMs = Date.parse(normalizedInput);
      if (Number.isFinite(parsedMs)) {
        const dt = new Date(parsedMs);
        const year = dt.getUTCFullYear();
        if (year >= MIN_YEAR && year <= MAX_YEAR) {
          return { date: formatDateInTimezone(dt, timezone), occurredAt: dt.toISOString() };
        }
      }
    }
    // If receivedAt was explicitly supplied with an impossible date or garbage and no valid date overrides it, drop it.
    if (!rawDate) return null;
  }

  if (rawDate) {
    const parsedDate = parseDate(rawDate);
    if (!parsedDate) return null;
    return { date: parsedDate, occurredAt: `${parsedDate}T12:00:00.000Z` };
  }

  const now = new Date();
  return { date: formatDateInTimezone(now, timezone), occurredAt: now.toISOString() };
}

export function parseSafeIsoDateTime(raw: unknown, fallbackDate: string): string {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed && hasValidLeadingDateIfPresent(trimmed)) {
      const parsedMs = Date.parse(trimmed);
      if (Number.isFinite(parsedMs)) {
        const dt = new Date(parsedMs);
        const year = dt.getUTCFullYear();
        if (year >= MIN_YEAR && year <= MAX_YEAR) {
          return dt.toISOString();
        }
      }
    }
  }
  return `${fallbackDate}T12:00:00.000Z`;
}

const STRICT_AMOUNT_CORE_REGEX = /^[-+]?(?:(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|\.\d+)$/;

/**
 * Strictly parses a numeric or formatted monetary amount token.
 * Rejects NaN, Infinity, 0, -0, scientific notation, garbage text, and absurd magnitudes.
 */
export function parseStrictAmount(raw: unknown): number | null {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw === 0 || Math.abs(raw) > MAX_TRANSACTION_AMOUNT) {
      return null;
    }
    return raw;
  }

  if (typeof raw !== 'string') return null;

  let text = stripControlChars(raw, true);
  if (!text) return null;

  let negativeFromParens = false;
  if (text.startsWith('(') && text.endsWith(')')) {
    negativeFromParens = true;
    text = text.slice(1, -1).trim();
  }

  // Strip optional leading or trailing currency code/symbol only (never inside the number)
  const leadingCurrency = new RegExp(
    `^(?:(?:${CURRENCY_CODE_PATTERN})\\b\\s*)?(?:CA\\$|US\\$|S\\$|A\\$|HK\\$|NT\\$|[៛€£¥฿₫$])?\\s*`,
    'i',
  );
  const trailingCurrency = new RegExp(
    `\\s*(?:CA\\$|US\\$|S\\$|A\\$|HK\\$|NT\\$|[៛€£¥฿₫$])?(?:\\s*\\b(?:${CURRENCY_CODE_PATTERN}))?$`,
    'i',
  );

  // Preserve leading sign if present before a currency symbol (e.g. "-$12.50" or "+USD 10.00")
  let signPrefix = '';
  if (text.startsWith('-') || text.startsWith('+')) {
    signPrefix = text[0]!;
    text = text.slice(1).trim();
  }

  text = text.replace(leadingCurrency, '').replace(trailingCurrency, '').trim();
  const core = `${signPrefix}${text}`;

  if (!STRICT_AMOUNT_CORE_REGEX.test(core)) {
    return null;
  }

  const num = Number(core.replace(/,/g, ''));
  if (!Number.isFinite(num) || num === 0 || Math.abs(num) > MAX_TRANSACTION_AMOUNT) {
    return null;
  }

  return negativeFromParens ? -Math.abs(num) : num;
}

export function joinNotificationFields(payload: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const key of ['title', 'subtitle', 'body', 'message', 'text']) {
    const value = getOwnString(payload, key);
    if (value) {
      const cleaned = stripControlChars(value, true);
      if (cleaned) parts.push(cleaned);
    }
  }
  return parts.join(' ').slice(0, MAX_NOTIFICATION_LENGTH).trim();
}

export function extractPrimaryNotificationAmount(
  message: string,
  defaultCurrency: string,
  treatBareDollarAsFallback = true,
): { amount: number; currency: string; matchedToken: string } | null {
  const safeMsg = message.slice(0, MAX_NOTIFICATION_LENGTH);
  const symPattern = '(?:CA\\$|US\\$|S\\$|A\\$|HK\\$|NT\\$|[៛€£¥฿₫$])';
  // Capture full numeric token (disjoint separators avoid ReDoS) and reject >2-decimal or malformed tokens
  // instead of truncating "$10.129" to "$10.12" or skipping to a later parenthetical amount.
  const rawNumPattern = '\\d+(?:,\\d+)*(?:\\.\\d+)*';
  const strictNotificationAmount = /^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?$/;

  // Matches the FIRST monetary amount in the message, preserving attached prefix/suffix currency:
  // Examples: "CAD 14.00 (USD 10.12)", "$14.25 CAD", "15,000 KHR", "៛15,000", "CA$9.99", "$12.50"
  const primaryRegex = new RegExp(
    `(?<![\\d.])(?:((?:${CURRENCY_CODE_PATTERN})\\b)\\s*(?:${symPattern}\\s*)?(${rawNumPattern})|(${symPattern})\\s*(${rawNumPattern})(?:\\s*((?:${CURRENCY_CODE_PATTERN})\\b))?|(${rawNumPattern})\\s*(?:${symPattern}\\s*)?((?:${CURRENCY_CODE_PATTERN})\\b)|(${rawNumPattern})\\s*(៛))`,
    'i',
  );

  const match = safeMsg.match(primaryRegex);
  if (!match) return null;

  const matchedToken = match[0].trim();
  const amountStr = match[2] ?? match[4] ?? match[6] ?? match[8] ?? '';
  if (!strictNotificationAmount.test(amountStr)) return null;

  const parsed = parseStrictAmount(amountStr);
  if (parsed === null) return null;

  const explicitCode = match[1] ?? match[5] ?? match[7];
  const currency = explicitCode
    ? normalizeCurrency(explicitCode, defaultCurrency)
    : match[9] === '៛'
      ? 'KHR'
      : detectCurrencyFromToken(matchedToken, defaultCurrency, treatBareDollarAsFallback);

  return { amount: Math.abs(parsed), currency, matchedToken };
}

export const DECLINED_ALERT_REGEX =
  /\b(?:was\s+declined|transaction\s+declined|payment\s+declined|card\s+declined|declined\s+at|transaction\s+failed|payment\s+failed|insufficient\s+funds|unsuccessful)\b/i;

const MERCHANT_STOP_REGEX =
  /\s+(?:with|using|on|via|by|card|ref\.?|trx|tx\s*id|balance|avail(?:able)?|ending|has\s+been|was\s+(?:credited|processed|issued|reversed|authorized|made)|to\s+your|your\s+(?:aba|td|bmo|rbc|visa|mastercard|debit|credit|card|account)|account\s+ending|for\s+more|approved|completed|succeeded|successful)\b|\.(?:\s|$)|[!|;]/i;

const MERCHANT_PREFIX_PATTERNS = [
  /\bmerchant\s*[:-]\s*/i,
  /\bpaid\s+(?:at|to)\s+/i,
  /\bpurchase\s+at\s+/i,
  /\bspent\b[^.!|\n]{0,40}?\bat\s+/i,
  /\bpayment\b[^.!|\n]{0,40}?\b(?:to|at)\s+/i,
  /\btransferred\s+to\s+/i,
  /\bat\s+/i,
  /\bto\s+/i,
];

const REFUND_PREFIX_PATTERNS = [
  /\bmerchant\s*[:-]\s*/i,
  /\brefund(?:ed)?\b[^.!|\n]{0,40}?\bfrom\s+/i,
  /\breversed?\b[^.!|\n]{0,40}?\bfrom\s+/i,
  /\bfrom\s+/i,
  /\bat\s+/i,
];

/**
 * Extracts Unicode/Khmer-safe merchant names in linear time without backtracking risk.
 */
export function extractNotificationMerchant(
  message: string,
  isRefund: boolean,
  fallback: string,
): string {
  const safeMsg = message.slice(0, MAX_NOTIFICATION_LENGTH);
  const patterns = isRefund ? REFUND_PREFIX_PATTERNS : MERCHANT_PREFIX_PATTERNS;

  for (const prefixRegex of patterns) {
    const match = prefixRegex.exec(safeMsg);
    if (!match) continue;
    const after = safeMsg.slice(match.index + match[0].length);
    const stop = MERCHANT_STOP_REGEX.exec(after);
    const rawCandidate = (stop ? after.slice(0, stop.index) : after)
      .replace(/^[\s:,\-]+|[\s:,\-]+$/g, '')
      .slice(0, 120);

    // Strip trailing "(KHQR)" / "(USD 10.12)" noise if it's strictly a payment rail tag
    const candidate = rawCandidate
      .replace(/\s*\((?:khqr|aba\s*pay|apple\s*pay)\)\s*$/i, '')
      .trim();

    if (candidate.length >= 2 && !/^(?:your|the|a|an|account|card)\b/i.test(candidate)) {
      return candidate;
    }
  }

  return fallback;
}

export function extractCardLabelFromMessage(
  message: string,
  bankPrefix: 'ABA' | 'TD' | 'BMO' | 'RBC',
  fallback: string,
): string {
  const maskMatch = message.match(
    /\b(visa|mastercard|mc|unionpay|jcb|debit|credit|card)\s*(?:card)?\s*(?:ending\s+(?:in\s+)?)?\*?\s*(\d{4})\b/i,
  );
  if (maskMatch?.[1] && maskMatch?.[2]) {
    const rawBrand = maskMatch[1].toLowerCase();
    const brand =
      rawBrand === 'mc' || rawBrand === 'mastercard'
        ? 'Mastercard'
        : rawBrand === 'visa'
          ? 'Visa'
          : rawBrand === 'unionpay'
            ? 'UnionPay'
            : rawBrand === 'jcb'
              ? 'JCB'
              : 'Card';
    return `${bankPrefix} ${brand} *${maskMatch[2]}`;
  }

  const starMask = message.match(/\*(\d{4})\b/);
  if (starMask?.[1]) {
    return `${bankPrefix} Card *${starMask[1]}`;
  }

  if (bankPrefix === 'ABA') {
    if (/\bkhqr\b/i.test(message)) return 'ABA KHQR';
    if (/\baba\s*pay\b/i.test(message)) return 'ABA PAY';
  }

  return fallback;
}
