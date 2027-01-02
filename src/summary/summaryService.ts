import type { TrackerStore } from '../db/store.js';
import { SETTING_TIMEZONE } from '../pipeline/ingestionService.js';
import type { DailySpendingSummary } from '../types/transaction.js';

export const DEFAULT_TIMEZONE = 'America/Montreal';
export const DEFAULT_SUMMARY_TIME = '20:00';
export const DEFAULT_SYNC_INTERVAL_MINUTES = 120;

export const SETTING_SUMMARY_TIME = 'daily_summary_time';
export const SETTING_SYNC_INTERVAL_MINUTES = 'auto_sync_interval_minutes';

export function parseSummaryTime(raw: string): { hour: number; minute: number; normalized: string } | null {
  const match = raw.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    return null;
  }
  return {
    hour,
    minute,
    normalized: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
  };
}

export function parseSyncIntervalMinutes(raw: string | number): number | null {
  const num = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isInteger(num) || num < 5 || num > 1440) {
    return null;
  }
  return num;
}

const ZERO_DECIMAL_CURRENCIES = new Set(['KHR', 'JPY', 'VND', 'KRW']);

function round2(n: number): number {
  const rounded = Math.round((n + Number.EPSILON) * 100) / 100;
  return rounded === 0 ? 0 : rounded;
}

export function formatNumber(amount: number, decimals = 2): string {
  const factor = 10 ** decimals;
  const rounded = Math.round((amount + Number.EPSILON) * factor) / factor;
  const normalized = rounded === 0 ? 0 : rounded;
  const sign = normalized < 0 ? '-' : '';
  const absFormatted = Math.abs(normalized).toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
  return `${sign}${absFormatted}`;
}

export function formatFiat(amount: number, currency?: string, decimals = 2): string {
  const factor = 10 ** decimals;
  const rounded = Math.round((amount + Number.EPSILON) * factor) / factor;
  const normalized = rounded === 0 ? 0 : rounded;
  const sign = normalized < 0 ? '-' : '';
  const absFormatted = Math.abs(normalized).toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
  return currency ? `${sign}$${absFormatted} ${currency}` : `${sign}$${absFormatted}`;
}

export function formatCurrencyAmount(amount: number, currency: string): string {
  const ccy = currency.trim().toUpperCase();
  const decimals = ZERO_DECIMAL_CURRENCIES.has(ccy) ? 0 : 2;
  return `${formatNumber(amount, decimals)} ${ccy}`;
}

export function formatDateTimeInTimezone(date: Date, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const pick = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((p) => p.type === type)?.value ?? '00';
  const hour = pick('hour') === '24' ? '00' : pick('hour');
  return `${pick('year')}-${pick('month')}-${pick('day')} ${hour}:${pick('minute')} ${timezone}`;
}

export function isValidCalendarDate(dateStr: string): boolean {
  const match = dateStr.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

function getOrCreateRecordEntry<T>(record: Record<string, T>, key: string, initial: () => T): T {
  if (!Object.hasOwn(record, key)) {
    const value = initial();
    Object.defineProperty(record, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
    return value;
  }
  return record[key]!;
}

export function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

/**
 * Formats a Date as YYYY-MM-DD in the given IANA timezone.
 */
export function formatDateInTimezone(date: Date, timezone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

export class SummaryService {
  constructor(
    private readonly store: TrackerStore,
    private readonly defaultTimezone: string = DEFAULT_TIMEZONE,
  ) {}

  getActiveTimezone(): string {
    const saved = this.store.getSetting(SETTING_TIMEZONE);
    if (saved && isValidTimezone(saved)) {
      return saved;
    }
    return this.defaultTimezone;
  }

  setActiveTimezone(tz: string): void {
    if (!isValidTimezone(tz)) {
      throw new Error(`Invalid IANA timezone "${tz}"`);
    }
    this.store.setSetting(SETTING_TIMEZONE, tz);
  }

  getDailySummaryTime(): { hour: number; minute: number; normalized: string } {
    const saved = this.store.getSetting(SETTING_SUMMARY_TIME);
    if (saved) {
      const parsed = parseSummaryTime(saved);
      if (parsed) return parsed;
    }
    return parseSummaryTime(DEFAULT_SUMMARY_TIME)!;
  }

  setDailySummaryTime(raw: string): { hour: number; minute: number; normalized: string } {
    const parsed = parseSummaryTime(raw);
    if (!parsed) {
      throw new Error(`Invalid summary time "${raw}". Expected 24-hour HH:MM (e.g. 20:00).`);
    }
    this.store.setSetting(SETTING_SUMMARY_TIME, parsed.normalized);
    return parsed;
  }

  getAutoSyncIntervalMinutes(): number {
    const saved = this.store.getSetting(SETTING_SYNC_INTERVAL_MINUTES);
    if (saved) {
      const parsed = parseSyncIntervalMinutes(saved);
      if (parsed !== null) return parsed;
    }
    return DEFAULT_SYNC_INTERVAL_MINUTES;
  }

  setAutoSyncIntervalMinutes(minutes: number): number {
    const parsed = parseSyncIntervalMinutes(minutes);
    if (parsed === null) {
      throw new Error('Sync interval must be an integer between 5 and 1440 minutes.');
    }
    this.store.setSetting(SETTING_SYNC_INTERVAL_MINUTES, String(parsed));
    return parsed;
  }

  buildDailySummary(dateOverride?: string): DailySpendingSummary {
    const timezone = this.getActiveTimezone();
    const date = dateOverride ?? formatDateInTimezone(new Date(), timezone);
    const allTransactions = this.store.getTransactionsByDate(date);
    const transactions = allTransactions.filter((tx) => !tx.isExcluded);
    const excludedCount = allTransactions.length - transactions.length;

    let totalUsd = 0;
    let totalCad = 0;
    const byBank: DailySpendingSummary['byBank'] = {};
    const byCategory: DailySpendingSummary['byCategory'] = {};
    const byOriginalCurrency: DailySpendingSummary['byOriginalCurrency'] = {};

    for (const tx of transactions) {
      totalUsd += tx.amountUsd;
      totalCad += tx.amountCad;

      const bankKey = tx.bank.toUpperCase();
      const bankStats = getOrCreateRecordEntry(byBank, bankKey, () => ({
        count: 0,
        usd: 0,
        cad: 0,
      }));
      bankStats.count += 1;
      bankStats.usd = round2(bankStats.usd + tx.amountUsd);
      bankStats.cad = round2(bankStats.cad + tx.amountCad);

      const categoryStats = getOrCreateRecordEntry(byCategory, tx.category, () => ({
        count: 0,
        usd: 0,
        cad: 0,
      }));
      categoryStats.count += 1;
      categoryStats.usd = round2(categoryStats.usd + tx.amountUsd);
      categoryStats.cad = round2(categoryStats.cad + tx.amountCad);

      const signedOriginal =
        tx.direction === 'refund' ? -Math.abs(tx.originalAmount) : Math.abs(tx.originalAmount);
      const currentOriginal = Object.hasOwn(byOriginalCurrency, tx.originalCurrency)
        ? byOriginalCurrency[tx.originalCurrency]!
        : 0;
      Object.defineProperty(byOriginalCurrency, tx.originalCurrency, {
        value: round2(currentOriginal + signedOriginal),
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }

    return {
      date,
      timezone,
      transactionCount: transactions.length,
      excludedCount,
      totalUsd: round2(totalUsd),
      totalCad: round2(totalCad),
      byBank,
      byCategory,
      byOriginalCurrency,
      transactions,
    };
  }

  formatTelegramMessage(summary: DailySpendingSummary): string {
    const lines: string[] = [
      `Daily Expense Summary (${summary.date})`,
      `Timezone: ${summary.timezone}`,
      '',
    ];

    if (summary.transactionCount === 0) {
      lines.push('No expenses logged for this date.');
      lines.push('Drop an ABA PDF or TD/BMO/RBC CSV statement here if any card spend is missing.');
      return lines.join('\n');
    }

    lines.push(`Total USD: ${formatFiat(summary.totalUsd, 'USD')}`);
    lines.push(`Total CAD: ${formatFiat(summary.totalCad, 'CAD')}`);
    lines.push(
      summary.excludedCount && summary.excludedCount > 0
        ? `Transactions: ${summary.transactionCount} (${summary.excludedCount} ignored)`
        : `Transactions: ${summary.transactionCount}`,
    );

    const origCurrencies = Object.entries(summary.byOriginalCurrency);
    if (origCurrencies.length > 0) {
      const origLine = origCurrencies
        .map(([ccy, amt]) => formatCurrencyAmount(amt, ccy))
        .join(' | ');
      lines.push(`Original currencies: ${origLine}`);
    }

    lines.push('', 'By card:');
    for (const [bank, stats] of Object.entries(summary.byBank)) {
      lines.push(
        `- ${bank}: ${formatFiat(stats.usd, 'USD')} / ${formatFiat(stats.cad, 'CAD')} (${stats.count})`,
      );
    }

    lines.push('', 'By category:');
    const sortedCats = Object.entries(summary.byCategory).sort((a, b) => b[1].usd - a[1].usd);
    for (const [category, stats] of sortedCats) {
      lines.push(
        `- ${category}: ${formatFiat(stats.usd, 'USD')} / ${formatFiat(stats.cad, 'CAD')} (${stats.count})`,
      );
    }

    lines.push('', 'Items:');
    for (const tx of summary.transactions.slice(0, 15)) {
      const sign = tx.direction === 'refund' ? '-' : '';
      lines.push(
        `- [${tx.bank.toUpperCase()}] ${tx.merchant}: ${sign}${formatCurrencyAmount(Math.abs(tx.originalAmount), tx.originalCurrency)} (${formatFiat(tx.amountUsd, 'USD')} / ${formatFiat(tx.amountCad, 'CAD')})`,
      );
    }
    if (summary.transactions.length > 15) {
      lines.push(`...and ${summary.transactions.length - 15} more in Google Sheets.`);
    }

    return lines.join('\n');
  }
}
