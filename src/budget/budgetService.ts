import type { TrackerStore } from '../db/store.js';
import {
  formatDateInTimezone,
  formatFiat,
  isValidCalendarDate,
  type SummaryService,
} from '../summary/summaryService.js';
import type { EnrichedTransaction, StoredTransaction } from '../types/transaction.js';

export type BudgetCurrency = 'CAD' | 'USD';
export type BudgetVerdict = 'ON_TRACK' | 'TIGHT' | 'AT_RISK' | 'OVER_BUDGET';
export type TransactionBudgetBucket = 'recurring_fixed' | 'one_off_lumpy' | 'variable';

export interface FixedMonthlyBill {
  name: string;
  amount: number;
}

export interface BudgetConfig {
  currency: BudgetCurrency;
  monthlyLimit: number | null;
  totalLimit: number | null;
  startDate: string | null;
  endDate: string | null;
  fixedBills: FixedMonthlyBill[];
}

export interface MonthlyPacing {
  monthLabel: string;
  monthStart: string;
  monthEnd: string;
  limit: number;
  actualSpent: number;
  actualFixedSpent: number;
  actualOneOffLumpySpent: number;
  actualVariableSpent: number;
  plannedMonthlyFixed: number;
  reservedRemainingFixed: number;
  remainingBudget: number;
  percentUsed: number;
  daysElapsed: number;
  daysRemaining: number;
  dailyVariableBurnRate: number;
  recent7dVariableRate: number;
  projectedTotal: number;
  projectedDelta: number;
  safeDailyVariable: number;
  runwayDate: string | null;
  isEarlyEstimate: boolean;
  verdict: BudgetVerdict;
}

export interface TotalPacing {
  startDate: string;
  endDate: string;
  limit: number;
  actualSpent: number;
  actualFixedSpent: number;
  actualOneOffLumpySpent: number;
  actualVariableSpent: number;
  plannedMonthlyFixed: number;
  reservedRemainingFixed: number;
  remainingBudget: number;
  percentUsed: number;
  totalDays: number;
  daysElapsed: number;
  daysRemaining: number;
  dailyVariableBurnRate: number;
  recent7dVariableRate: number;
  projectedTotal: number;
  projectedDelta: number;
  safeDailyVariable: number;
  runwayDate: string | null;
  willMakeIt: boolean;
  isEarlyEstimate: boolean;
  verdict: BudgetVerdict;
}

export interface BudgetForecast {
  asOfDate: string;
  timezone: string;
  config: BudgetConfig;
  monthly: MonthlyPacing | null;
  total: TotalPacing | null;
}

const SETTING_BUDGET_CONFIG = 'budget_config_v1';
const SETTING_BUDGET_ALERTS = 'budget_alerts_sent_v1';
const SETTING_CATEGORY_TARGETS = 'budget_category_targets_v1';

export const DEFAULT_CATEGORY_TARGETS: Record<string, number> = {
  Groceries: 360,
  'Food & Dining': 220,
  Shopping: 100,
  Entertainment: 70,
};

const RECURRING_FIXED_CATEGORIES = new Set([
  'Rent & Housing',
  'Health Insurance',
  'Telecom & SIM',
]);

const ONE_OFF_LUMPY_CATEGORIES = new Set([
  'Flights & Travel',
  'Lodging',
]);

const TRANSIT_PASS_PATTERN = /\b(stm|opus|exo|ttc|presto|compass|transit\s*pass|monthly\s*pass)\b/i;

function round2(n: number): number {
  const rounded = Math.round((n + Number.EPSILON) * 100) / 100;
  return rounded === 0 ? 0 : rounded;
}

function parseUtcDate(dateStr: string): Date {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y!, m! - 1, d!));
}

function formatUtcDate(date: Date): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function addDays(dateStr: string, days: number): string {
  const dt = parseUtcDate(dateStr);
  dt.setUTCDate(dt.getUTCDate() + days);
  return formatUtcDate(dt);
}

function diffDays(startStr: string, endStr: string): number {
  const ms = parseUtcDate(endStr).getTime() - parseUtcDate(startStr).getTime();
  return Math.round(ms / 86_400_000);
}

function getMonthBounds(dateStr: string): { monthStart: string; monthEnd: string; daysInMonth: number } {
  const dt = parseUtcDate(dateStr);
  const year = dt.getUTCFullYear();
  const month = dt.getUTCMonth(); // 0-indexed
  const daysInMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const monthStr = String(month + 1).padStart(2, '0');
  return {
    monthStart: `${year}-${monthStr}-01`,
    monthEnd: `${year}-${monthStr}-${String(daysInMonth).padStart(2, '0')}`,
    daysInMonth,
  };
}

/**
 * Counts how many upcoming 1st-of-month billing dates fall strictly after `afterDate`
 * and on or before `endDate`.
 */
export function countUpcomingMonthlyBillingDates(afterDate: string, endDate: string): number {
  if (afterDate >= endDate) return 0;
  const start = parseUtcDate(afterDate);
  const end = parseUtcDate(endDate);

  let year = start.getUTCFullYear();
  let month = start.getUTCMonth() + 1; // next month's 1st
  if (month > 11) {
    month = 0;
    year += 1;
  }

  let count = 0;
  while (true) {
    const first = new Date(Date.UTC(year, month, 1));
    if (first.getTime() > end.getTime()) break;
    count += 1;
    month += 1;
    if (month > 11) {
      month = 0;
      year += 1;
    }
  }
  return count;
}

function getTxAmountInCurrency(tx: EnrichedTransaction, currency: BudgetCurrency): number {
  return currency === 'USD' ? tx.amountUsd : tx.amountCad;
}

/**
 * Separates transactions into 3 buckets:
 * - `recurring_fixed`: monthly bills (Rent & Housing, Health Insurance, Telecom & SIM, transit pass
 *   when a Transport fixed bill is set, custom bill match, or user fixed override). Only this bucket
 *   reduces `reservedRemainingFixed`.
 * - `one_off_lumpy`: Flights & Travel and Lodging. Counts toward actualSpent and total budget, stays
 *   out of variable daily burn, and never cancels out unpaid recurring fixed bills.
 * - `variable`: everyday discretionary spending.
 */
export function classifyTransactionBucket(
  tx: EnrichedTransaction | StoredTransaction,
  fixedBills: FixedMonthlyBill[],
): TransactionBudgetBucket {
  if ('isFixedOverride' in tx && tx.isFixedOverride === true) {
    return 'recurring_fixed';
  }

  if (RECURRING_FIXED_CATEGORIES.has(tx.category)) {
    return 'recurring_fixed';
  }

  const merchantLower = tx.merchant.toLowerCase();
  const hasTransportFixedBill = fixedBills.some((b) =>
    /\b(transport|transit|stm|opus|metro|bus|pass)\b/i.test(b.name),
  );
  if (hasTransportFixedBill && tx.category === 'Transport' && TRANSIT_PASS_PATTERN.test(tx.merchant)) {
    return 'recurring_fixed';
  }

  for (const bill of fixedBills) {
    const token = bill.name.trim().toLowerCase();
    if (token.length >= 3 && merchantLower.includes(token)) {
      return 'recurring_fixed';
    }
  }

  if (ONE_OFF_LUMPY_CATEGORIES.has(tx.category)) {
    return 'one_off_lumpy';
  }

  return 'variable';
}

/**
 * Convenience predicate returning true when a transaction is excluded from everyday variable burn
 * (`recurring_fixed` or `one_off_lumpy`).
 */
export function isFixedOrLumpyTransaction(
  tx: EnrichedTransaction | StoredTransaction,
  fixedBills: FixedMonthlyBill[],
): boolean {
  return classifyTransactionBucket(tx, fixedBills) !== 'variable';
}

function computeVerdict(
  actualSpent: number,
  reservedRemainingFixed: number,
  projectedTotal: number,
  limit: number,
  isEarlyEstimate: boolean,
): BudgetVerdict {
  if (actualSpent > limit) return 'OVER_BUDGET';
  if (isEarlyEstimate && actualSpent + reservedRemainingFixed <= limit) return 'ON_TRACK';
  if (projectedTotal > limit) return 'AT_RISK';
  if (projectedTotal >= limit * 0.95) return 'TIGHT';
  return 'ON_TRACK';
}

function computeBlendedVariableRate(
  allTxsInPeriod: Array<EnrichedTransaction | StoredTransaction>,
  periodStart: string,
  asOfDate: string,
  daysElapsed: number,
  currency: BudgetCurrency,
  fixedBills: FixedMonthlyBill[],
  limit: number,
  plannedFixedForPeriod: number,
  totalPeriodDays: number,
): { blendedRate: number; recent7dRate: number; overallVariableRate: number; isEarlyEstimate: boolean } {
  const isEarlyEstimate = daysElapsed <= 3;
  if (daysElapsed <= 0) {
    return { blendedRate: 0, recent7dRate: 0, overallVariableRate: 0, isEarlyEstimate };
  }

  let overallVar = 0;
  const trailingStart = addDays(asOfDate, -6);
  const effectiveTrailingStart = trailingStart > periodStart ? trailingStart : periodStart;
  const trailingDays = Math.max(1, diffDays(effectiveTrailingStart, asOfDate) + 1);
  let recent7dVar = 0;

  for (const tx of allTxsInPeriod) {
    if (tx.date > asOfDate) continue;
    if (classifyTransactionBucket(tx, fixedBills) !== 'variable') continue;
    const amt = getTxAmountInCurrency(tx, currency);
    overallVar += amt;
    if (tx.date >= effectiveTrailingStart) {
      recent7dVar += amt;
    }
  }

  const overallVariableRate = Math.max(0, overallVar) / daysElapsed;
  const recent7dRate = Math.max(0, recent7dVar) / trailingDays;

  let blendedRate: number;
  if (daysElapsed <= 3) {
    const plannedDailyVar =
      totalPeriodDays > 0 ? Math.max(0, (limit - plannedFixedForPeriod) / totalPeriodDays) : 0;
    const weight = daysElapsed / 4;
    blendedRate = weight * overallVariableRate + (1 - weight) * plannedDailyVar;
  } else if (daysElapsed >= 7) {
    blendedRate = 0.7 * recent7dRate + 0.3 * overallVariableRate;
  } else {
    blendedRate = overallVariableRate;
  }

  return {
    blendedRate: round2(blendedRate),
    recent7dRate: round2(recent7dRate),
    overallVariableRate: round2(overallVariableRate),
    isEarlyEstimate,
  };
}

/**
 * Simulates day-by-day forward spend from `asOfDate + 1` until cumulative spend exceeds `limit`
 * (or passes `endDate`). Accounts for both daily variable burn and monthly fixed bills on the 1st.
 */
function simulateRunwayDate(params: {
  asOfDate: string;
  endDate: string;
  limit: number;
  actualSpent: number;
  remainingFixedThisMonth: number;
  plannedMonthlyFixed: number;
  dailyVariableRate: number;
  includeFutureMonthFixed: boolean;
}): { runwayDate: string | null; willMakeIt: boolean } {
  const {
    asOfDate,
    endDate,
    limit,
    actualSpent,
    remainingFixedThisMonth,
    plannedMonthlyFixed,
    dailyVariableRate,
    includeFutureMonthFixed,
  } = params;

  if (actualSpent >= limit) {
    return { runwayDate: asOfDate, willMakeIt: false };
  }

  let balance = limit - actualSpent - remainingFixedThisMonth;
  if (balance < 0) {
    // Remaining fixed bills due this month already exceed remaining funds
    return { runwayDate: asOfDate, willMakeIt: false };
  }

  if (asOfDate >= endDate) {
    return { runwayDate: null, willMakeIt: balance >= 0 };
  }

  // Simulate up to endDate (and up to 3650 days if checking runway past endDate is not needed)
  const maxDaysToEnd = diffDays(asOfDate, endDate);
  let cursor = asOfDate;

  for (let i = 1; i <= maxDaysToEnd; i += 1) {
    cursor = addDays(cursor, 1);
    if (includeFutureMonthFixed && cursor.endsWith('-01')) {
      balance -= plannedMonthlyFixed;
    }
    balance -= dailyVariableRate;
    if (balance < 0) {
      return { runwayDate: cursor, willMakeIt: false };
    }
  }

  return { runwayDate: null, willMakeIt: true };
}

export function calculateBudgetForecast(params: {
  config: BudgetConfig;
  asOfDate: string;
  timezone: string;
  monthTransactions: Array<EnrichedTransaction | StoredTransaction>;
  tripTransactions: Array<EnrichedTransaction | StoredTransaction>;
}): BudgetForecast {
  const { config, asOfDate, timezone } = params;
  const monthTransactions = params.monthTransactions.filter(
    (tx) => !('isExcluded' in tx && tx.isExcluded === true),
  );
  const tripTransactions = params.tripTransactions.filter(
    (tx) => !('isExcluded' in tx && tx.isExcluded === true),
  );
  const plannedMonthlyFixed = round2(
    config.fixedBills.reduce((sum, b) => sum + Math.max(0, b.amount), 0),
  );

  // 1. Monthly pacing
  let monthly: MonthlyPacing | null = null;
  const { monthStart, monthEnd, daysInMonth } = getMonthBounds(asOfDate);
  const daysElapsedInMonth = Math.min(daysInMonth, Math.max(1, diffDays(monthStart, asOfDate) + 1));
  const daysRemainingInMonth = Math.max(0, daysInMonth - daysElapsedInMonth);

  let monthRecurringFixedActual = 0;
  let monthOneOffLumpyActual = 0;
  let monthVarActual = 0;
  for (const tx of monthTransactions) {
    const amt = getTxAmountInCurrency(tx, config.currency);
    const bucket = classifyTransactionBucket(tx, config.fixedBills);
    if (bucket === 'recurring_fixed') {
      monthRecurringFixedActual += amt;
    } else if (bucket === 'one_off_lumpy') {
      monthOneOffLumpyActual += amt;
    } else {
      monthVarActual += amt;
    }
  }
  const monthTotalActual = round2(
    monthRecurringFixedActual + monthOneOffLumpyActual + monthVarActual,
  );
  // Only recurring fixed bills reduce reservedRemainingFixed; flights/lodging never cancel Rent/Health/SIM
  const reservedFixedThisMonth = round2(
    Math.max(0, plannedMonthlyFixed - Math.max(0, monthRecurringFixedActual)),
  );

  if (config.monthlyLimit !== null && config.monthlyLimit > 0) {
    const { blendedRate, recent7dRate, isEarlyEstimate } = computeBlendedVariableRate(
      monthTransactions,
      monthStart,
      asOfDate,
      daysElapsedInMonth,
      config.currency,
      config.fixedBills,
      config.monthlyLimit,
      plannedMonthlyFixed,
      daysInMonth,
    );

    const projectedTotal = round2(
      monthTotalActual + reservedFixedThisMonth + blendedRate * daysRemainingInMonth,
    );
    const remainingBudget = round2(config.monthlyLimit - monthTotalActual);
    const spendableAfterFixed = config.monthlyLimit - monthTotalActual - reservedFixedThisMonth;
    const safeDailyVariable =
      daysRemainingInMonth > 0
        ? round2(Math.max(0, spendableAfterFixed / daysRemainingInMonth))
        : round2(Math.max(0, spendableAfterFixed));

    const { runwayDate } = simulateRunwayDate({
      asOfDate,
      endDate: monthEnd,
      limit: config.monthlyLimit,
      actualSpent: monthTotalActual,
      remainingFixedThisMonth: reservedFixedThisMonth,
      plannedMonthlyFixed,
      dailyVariableRate: blendedRate,
      includeFutureMonthFixed: false,
    });

    monthly = {
      monthLabel: asOfDate.slice(0, 7),
      monthStart,
      monthEnd,
      limit: config.monthlyLimit,
      actualSpent: monthTotalActual,
      actualFixedSpent: round2(monthRecurringFixedActual),
      actualOneOffLumpySpent: round2(monthOneOffLumpyActual),
      actualVariableSpent: round2(monthVarActual),
      plannedMonthlyFixed,
      reservedRemainingFixed: reservedFixedThisMonth,
      remainingBudget,
      percentUsed: round2((monthTotalActual / config.monthlyLimit) * 100),
      daysElapsed: daysElapsedInMonth,
      daysRemaining: daysRemainingInMonth,
      dailyVariableBurnRate: blendedRate,
      recent7dVariableRate: recent7dRate,
      projectedTotal,
      projectedDelta: round2(config.monthlyLimit - projectedTotal),
      safeDailyVariable,
      runwayDate,
      isEarlyEstimate,
      verdict: computeVerdict(
        monthTotalActual,
        reservedFixedThisMonth,
        projectedTotal,
        config.monthlyLimit,
        isEarlyEstimate,
      ),
    };
  }

  // 2. Total trip/stay pacing
  let total: TotalPacing | null = null;
  if (
    config.totalLimit !== null &&
    config.totalLimit > 0 &&
    config.startDate &&
    config.endDate &&
    config.startDate <= config.endDate
  ) {
    const totalDays = diffDays(config.startDate, config.endDate) + 1;
    let daysElapsed = 0;
    let daysRemaining = totalDays;
    if (asOfDate < config.startDate) {
      daysElapsed = 0;
      daysRemaining = totalDays;
    } else if (asOfDate > config.endDate) {
      daysElapsed = totalDays;
      daysRemaining = 0;
    } else {
      daysElapsed = diffDays(config.startDate, asOfDate) + 1;
      daysRemaining = diffDays(asOfDate, config.endDate);
    }

    let tripRecurringFixedActual = 0;
    let tripOneOffLumpyActual = 0;
    let tripVarActual = 0;
    for (const tx of tripTransactions) {
      const amt = getTxAmountInCurrency(tx, config.currency);
      const bucket = classifyTransactionBucket(tx, config.fixedBills);
      if (bucket === 'recurring_fixed') {
        tripRecurringFixedActual += amt;
      } else if (bucket === 'one_off_lumpy') {
        tripOneOffLumpyActual += amt;
      } else {
        tripVarActual += amt;
      }
    }
    const tripTotalActual = round2(
      tripRecurringFixedActual + tripOneOffLumpyActual + tripVarActual,
    );

    const startMonthHasFirst = config.startDate.endsWith('-01') ? 1 : 0;
    const totalBillingFirsts =
      countUpcomingMonthlyBillingDates(config.startDate, config.endDate) + startMonthHasFirst;
    const totalMonthsForFixed = Math.max(totalBillingFirsts, totalDays >= 20 ? 1 : 0);
    const plannedFixedForTotal = round2(totalMonthsForFixed * plannedMonthlyFixed);

    // Count remaining fixed bills for current month (if inside trip) + upcoming 1st-of-month dates in trip
    let reservedRemainingFixed = 0;
    if (asOfDate < config.startDate) {
      reservedRemainingFixed = round2(
        Math.max(0, plannedFixedForTotal - Math.max(0, tripRecurringFixedActual)),
      );
    } else if (asOfDate <= config.endDate) {
      const upcomingFirsts = countUpcomingMonthlyBillingDates(asOfDate, config.endDate);
      reservedRemainingFixed = round2(reservedFixedThisMonth + upcomingFirsts * plannedMonthlyFixed);
    }

    const effectiveAsOf = asOfDate > config.endDate ? config.endDate : asOfDate;
    const { blendedRate, recent7dRate, isEarlyEstimate } = computeBlendedVariableRate(
      tripTransactions,
      config.startDate,
      effectiveAsOf,
      daysElapsed,
      config.currency,
      config.fixedBills,
      config.totalLimit,
      plannedFixedForTotal,
      totalDays,
    );

    const projectedTotal = round2(
      tripTotalActual + reservedRemainingFixed + blendedRate * daysRemaining,
    );
    const remainingBudget = round2(config.totalLimit - tripTotalActual);
    const spendableAfterFixed = config.totalLimit - tripTotalActual - reservedRemainingFixed;
    const safeDailyVariable =
      daysRemaining > 0
        ? round2(Math.max(0, spendableAfterFixed / daysRemaining))
        : round2(Math.max(0, spendableAfterFixed));

    const sim = simulateRunwayDate({
      asOfDate: effectiveAsOf,
      endDate: config.endDate,
      limit: config.totalLimit,
      actualSpent: tripTotalActual,
      remainingFixedThisMonth: asOfDate <= config.endDate ? reservedFixedThisMonth : 0,
      plannedMonthlyFixed,
      dailyVariableRate: blendedRate,
      includeFutureMonthFixed: true,
    });

    total = {
      startDate: config.startDate,
      endDate: config.endDate,
      limit: config.totalLimit,
      actualSpent: tripTotalActual,
      actualFixedSpent: round2(tripRecurringFixedActual),
      actualOneOffLumpySpent: round2(tripOneOffLumpyActual),
      actualVariableSpent: round2(tripVarActual),
      plannedMonthlyFixed,
      reservedRemainingFixed,
      remainingBudget,
      percentUsed: round2((tripTotalActual / config.totalLimit) * 100),
      totalDays,
      daysElapsed,
      daysRemaining,
      dailyVariableBurnRate: blendedRate,
      recent7dVariableRate: recent7dRate,
      projectedTotal,
      projectedDelta: round2(config.totalLimit - projectedTotal),
      safeDailyVariable,
      runwayDate: sim.runwayDate,
      willMakeIt: sim.willMakeIt && projectedTotal <= config.totalLimit,
      isEarlyEstimate,
      verdict: computeVerdict(
        tripTotalActual,
        reservedRemainingFixed,
        projectedTotal,
        config.totalLimit,
        isEarlyEstimate,
      ),
    };
  }

  return {
    asOfDate,
    timezone,
    config,
    monthly,
    total,
  };
}

function verdictLabel(verdict: BudgetVerdict): string {
  switch (verdict) {
    case 'ON_TRACK':
      return 'ON TRACK';
    case 'TIGHT':
      return 'TIGHT';
    case 'AT_RISK':
      return 'AT RISK';
    case 'OVER_BUDGET':
      return 'OVER BUDGET';
  }
}

export class BudgetService {
  constructor(
    private readonly store: TrackerStore,
    private readonly summaryService: SummaryService,
  ) {}

  getConfig(): BudgetConfig {
    const raw = this.store.getSetting(SETTING_BUDGET_CONFIG);
    if (!raw) {
      return {
        currency: 'CAD',
        monthlyLimit: null,
        totalLimit: null,
        startDate: null,
        endDate: null,
        fixedBills: [],
      };
    }

    try {
      const parsed = JSON.parse(raw) as Partial<BudgetConfig>;
      const currency: BudgetCurrency = parsed.currency === 'USD' ? 'USD' : 'CAD';
      const monthlyLimit =
        typeof parsed.monthlyLimit === 'number' && Number.isFinite(parsed.monthlyLimit) && parsed.monthlyLimit > 0
          ? round2(parsed.monthlyLimit)
          : null;
      const totalLimit =
        typeof parsed.totalLimit === 'number' && Number.isFinite(parsed.totalLimit) && parsed.totalLimit > 0
          ? round2(parsed.totalLimit)
          : null;
      const startDate =
        typeof parsed.startDate === 'string' && isValidCalendarDate(parsed.startDate)
          ? parsed.startDate
          : null;
      const endDate =
        typeof parsed.endDate === 'string' && isValidCalendarDate(parsed.endDate)
          ? parsed.endDate
          : null;
      const fixedBills: FixedMonthlyBill[] = Array.isArray(parsed.fixedBills)
        ? parsed.fixedBills
            .filter(
              (b): b is FixedMonthlyBill =>
                typeof b === 'object' &&
                b !== null &&
                typeof b.name === 'string' &&
                b.name.trim().length > 0 &&
                typeof b.amount === 'number' &&
                Number.isFinite(b.amount) &&
                b.amount > 0,
            )
            .map((b) => ({ name: b.name.trim().slice(0, 40), amount: round2(b.amount) }))
        : [];

      return { currency, monthlyLimit, totalLimit, startDate, endDate, fixedBills };
    } catch {
      return {
        currency: 'CAD',
        monthlyLimit: null,
        totalLimit: null,
        startDate: null,
        endDate: null,
        fixedBills: [],
      };
    }
  }

  private saveConfig(config: BudgetConfig): BudgetConfig {
    this.store.setSetting(SETTING_BUDGET_CONFIG, JSON.stringify(config));
    return config;
  }

  replaceConfig(next: Partial<BudgetConfig>): BudgetConfig {
    const current = this.getConfig();
    const currency: BudgetCurrency =
      next.currency === 'USD' || next.currency === 'CAD' ? next.currency : current.currency;

    let monthlyLimit = current.monthlyLimit;
    if (next.monthlyLimit === null) {
      monthlyLimit = null;
    } else if (typeof next.monthlyLimit === 'number') {
      if (!Number.isFinite(next.monthlyLimit) || next.monthlyLimit <= 0 || next.monthlyLimit > 1_000_000_000) {
        throw new Error('Monthly budget must be a positive number.');
      }
      monthlyLimit = round2(next.monthlyLimit);
    }

    let totalLimit = current.totalLimit;
    if (next.totalLimit === null) {
      totalLimit = null;
    } else if (typeof next.totalLimit === 'number') {
      if (!Number.isFinite(next.totalLimit) || next.totalLimit <= 0 || next.totalLimit > 1_000_000_000) {
        throw new Error('Total budget must be a positive number.');
      }
      totalLimit = round2(next.totalLimit);
    }

    const startDate =
      next.startDate === undefined
        ? current.startDate
        : next.startDate === null
          ? null
          : isValidCalendarDate(next.startDate)
            ? next.startDate
            : (() => {
                throw new Error('Invalid start date. Use YYYY-MM-DD.');
              })();

    const endDate =
      next.endDate === undefined
        ? current.endDate
        : next.endDate === null
          ? null
          : isValidCalendarDate(next.endDate)
            ? next.endDate
            : (() => {
                throw new Error('Invalid end date. Use YYYY-MM-DD.');
              })();

    if (startDate && endDate && startDate > endDate) {
      throw new Error('Start date must be on or before end date.');
    }

    let fixedBills = current.fixedBills;
    if (Array.isArray(next.fixedBills)) {
      const dedup = new Map<string, FixedMonthlyBill>();
      for (const b of next.fixedBills) {
        if (!b || typeof b.name !== 'string') continue;
        const cleanName = b.name.trim().slice(0, 40);
        if (!cleanName) continue;
        if (typeof b.amount !== 'number' || !Number.isFinite(b.amount) || b.amount <= 0 || b.amount > 1_000_000_000) {
          throw new Error(`Invalid amount for fixed bill "${cleanName}".`);
        }
        dedup.set(cleanName.toLowerCase(), { name: cleanName, amount: round2(b.amount) });
      }
      fixedBills = [...dedup.values()];
    }

    return this.saveConfig({
      currency,
      monthlyLimit,
      totalLimit,
      startDate,
      endDate,
      fixedBills,
    });
  }

  getCategoryTargets(): Record<string, number> {
    const raw = this.store.getSetting(SETTING_CATEGORY_TARGETS);
    if (!raw) return { ...DEFAULT_CATEGORY_TARGETS };
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const clean: Record<string, number> = {};
      for (const [k, v] of Object.entries(parsed)) {
        const key = k.trim().slice(0, 48);
        if (key && typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1_000_000_000) {
          clean[key] = round2(v);
        }
      }
      return Object.keys(clean).length > 0 ? clean : { ...DEFAULT_CATEGORY_TARGETS };
    } catch {
      return { ...DEFAULT_CATEGORY_TARGETS };
    }
  }

  setCategoryTargets(targets: Record<string, number>): Record<string, number> {
    const clean: Record<string, number> = {};
    for (const [k, v] of Object.entries(targets)) {
      const key = k.trim().slice(0, 48);
      if (!key) continue;
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1_000_000_000) {
        throw new Error(`Invalid target for category "${key}".`);
      }
      clean[key] = round2(v);
    }
    this.store.setSetting(SETTING_CATEGORY_TARGETS, JSON.stringify(clean));
    return clean;
  }

  setCurrency(currency: BudgetCurrency): BudgetConfig {
    const config = this.getConfig();
    return this.saveConfig({ ...config, currency });
  }

  convertBudgetCurrency(targetCurrency: BudgetCurrency, rate: number): BudgetConfig {
    if (!Number.isFinite(rate) || rate <= 0) {
      throw new Error('Exchange rate must be a positive finite number.');
    }
    const config = this.getConfig();
    if (config.currency === targetCurrency) {
      return config;
    }
    const next: BudgetConfig = {
      ...config,
      currency: targetCurrency,
      monthlyLimit: config.monthlyLimit !== null ? round2(config.monthlyLimit * rate) : null,
      totalLimit: config.totalLimit !== null ? round2(config.totalLimit * rate) : null,
      fixedBills: config.fixedBills.map((b) => ({
        name: b.name,
        amount: round2(b.amount * rate),
      })),
    };
    return this.saveConfig(next);
  }

  setMonthlyLimit(amount: number, currency?: BudgetCurrency): BudgetConfig {
    if (!Number.isFinite(amount) || amount <= 0 || amount > 1_000_000_000) {
      throw new Error('Monthly budget must be a positive number.');
    }
    const config = this.getConfig();
    return this.saveConfig({
      ...config,
      monthlyLimit: round2(amount),
      currency: currency ?? config.currency,
    });
  }

  setTotalLimit(amount: number, currency?: BudgetCurrency): BudgetConfig {
    if (!Number.isFinite(amount) || amount <= 0 || amount > 1_000_000_000) {
      throw new Error('Total budget must be a positive number.');
    }
    const config = this.getConfig();
    return this.saveConfig({
      ...config,
      totalLimit: round2(amount),
      currency: currency ?? config.currency,
    });
  }

  setDateRange(startDate: string, endDate: string): BudgetConfig {
    if (!isValidCalendarDate(startDate) || !isValidCalendarDate(endDate)) {
      throw new Error('Invalid dates. Use YYYY-MM-DD YYYY-MM-DD (e.g. 2026-12-25 2027-06-30).');
    }
    if (startDate > endDate) {
      throw new Error('Start date must be on or before end date.');
    }
    const config = this.getConfig();
    return this.saveConfig({ ...config, startDate, endDate });
  }

  upsertFixedBill(name: string, amount: number): BudgetConfig {
    const cleanName = name.trim().slice(0, 40);
    if (!cleanName) {
      throw new Error('Bill name cannot be empty.');
    }
    if (!Number.isFinite(amount) || amount <= 0 || amount > 1_000_000_000) {
      throw new Error('Bill amount must be a positive number.');
    }
    const config = this.getConfig();
    const filtered = config.fixedBills.filter(
      (b) => b.name.toLowerCase() !== cleanName.toLowerCase(),
    );
    filtered.push({ name: cleanName, amount: round2(amount) });
    return this.saveConfig({ ...config, fixedBills: filtered });
  }

  removeFixedBill(name: string): { config: BudgetConfig; removed: boolean } {
    const target = name.trim().toLowerCase();
    const config = this.getConfig();
    const next = config.fixedBills.filter((b) => b.name.toLowerCase() !== target);
    const removed = next.length !== config.fixedBills.length;
    if (removed) {
      this.saveConfig({ ...config, fixedBills: next });
    }
    return { config: { ...config, fixedBills: next }, removed };
  }

  getForecast(asOfDateOverride?: string): BudgetForecast {
    const timezone = this.summaryService.getActiveTimezone();
    const asOfDate = asOfDateOverride ?? formatDateInTimezone(new Date(), timezone);
    const config = this.getConfig();

    const { monthStart, monthEnd } = getMonthBounds(asOfDate);
    const monthTransactions = this.store.getTransactionsInRange(monthStart, monthEnd);
    const tripTransactions =
      config.startDate && config.endDate && config.startDate <= config.endDate
        ? this.store.getTransactionsInRange(config.startDate, config.endDate)
        : [];

    return calculateBudgetForecast({
      config,
      asOfDate,
      timezone,
      monthTransactions,
      tripTransactions,
    });
  }

  /**
   * Checks whether monthly or total spending just crossed 80% or 100%.
   * Records sent alerts in SQLite so each threshold alerts only once per period.
   */
  checkThresholdAlerts(asOfDateOverride?: string): string[] {
    const forecast = this.getForecast(asOfDateOverride);
    const sent = this.getSentAlerts();
    const messages: string[] = [];
    const ccy = forecast.config.currency;
    let changed = false;

    const evaluate = (
      scopeKey: string,
      label: string,
      spent: number,
      reservedRemainingFixed: number,
      limit: number,
      percentUsed: number,
      safeDaily: number,
      daysLeft: number,
    ) => {
      const committedSpent = round2(spent + reservedRemainingFixed);
      const committedPercent = (committedSpent / limit) * 100;

      if (spent >= limit && !sent[`${scopeKey}:100`]) {
        const nowIso = new Date().toISOString();
        sent[`${scopeKey}:100`] = nowIso;
        sent[`${scopeKey}:80`] = nowIso;
        changed = true;
        const overAmt = Math.max(0, spent - limit);
        messages.push(
          overAmt > 0
            ? `Budget alert: ${label} reached ${percentUsed.toFixed(0)}% (${formatFiat(spent, ccy)} / ${formatFiat(limit, ccy)}). You are over budget by ${formatFiat(overAmt, ccy)}.`
            : `Budget alert: ${label} reached ${percentUsed.toFixed(0)}% (${formatFiat(spent, ccy)} / ${formatFiat(limit, ccy)}). You have reached 100% of your budget.`,
        );
        return;
      }

      if (committedPercent >= 80 && !sent[`${scopeKey}:80`]) {
        sent[`${scopeKey}:80`] = new Date().toISOString();
        changed = true;
        if (reservedRemainingFixed > 0) {
          messages.push(
            `Budget alert: ${label} reached ${committedPercent.toFixed(0)}% committed (${formatFiat(spent, ccy)} actual + ${formatFiat(reservedRemainingFixed, ccy)} reserved fixed = ${formatFiat(committedSpent, ccy)} / ${formatFiat(limit, ccy)}). Safe daily variable spend for the remaining ${daysLeft} day(s): ${formatFiat(safeDaily, ccy)}/day.`,
          );
        } else {
          messages.push(
            `Budget alert: ${label} reached ${committedPercent.toFixed(0)}% (${formatFiat(spent, ccy)} / ${formatFiat(limit, ccy)} committed). Safe daily variable spend for the remaining ${daysLeft} day(s): ${formatFiat(safeDaily, ccy)}/day.`,
          );
        }
      }
    };

    if (forecast.monthly) {
      evaluate(
        `monthly:${forecast.monthly.monthLabel}`,
        `Monthly budget (${forecast.monthly.monthLabel})`,
        forecast.monthly.actualSpent,
        forecast.monthly.reservedRemainingFixed,
        forecast.monthly.limit,
        forecast.monthly.percentUsed,
        forecast.monthly.safeDailyVariable,
        forecast.monthly.daysRemaining,
      );
    }

    if (forecast.total) {
      evaluate(
        `total:${forecast.total.startDate}:${forecast.total.endDate}`,
        `Total budget (${forecast.total.startDate} to ${forecast.total.endDate})`,
        forecast.total.actualSpent,
        forecast.total.reservedRemainingFixed,
        forecast.total.limit,
        forecast.total.percentUsed,
        forecast.total.safeDailyVariable,
        forecast.total.daysRemaining,
      );
    }

    if (changed) {
      this.store.setSetting(SETTING_BUDGET_ALERTS, JSON.stringify(sent));
    }

    return messages;
  }

  private getSentAlerts(): Record<string, string> {
    const raw = this.store.getSetting(SETTING_BUDGET_ALERTS);
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const clean: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === 'string') clean[k] = v;
      }
      return clean;
    } catch {
      return {};
    }
  }

  formatBudgetReport(forecast: BudgetForecast): string {
    const ccy = forecast.config.currency;
    const lines: string[] = [
      `Budget Pacing & Forecast (${forecast.asOfDate})`,
      `Budget currency: ${ccy}`,
    ];

    const fixedTotal = forecast.config.fixedBills.reduce((s, b) => s + b.amount, 0);
    if (forecast.config.fixedBills.length > 0) {
      const billsList = forecast.config.fixedBills
        .map((b) => `${b.name} ${formatFiat(b.amount, undefined, 0)}`)
        .join(', ');
      lines.push(`Monthly fixed bills: ${formatFiat(fixedTotal, ccy)} (${billsList})`);
    } else {
      lines.push('Monthly fixed bills: none set yet (tap Fixed Bills to add Rent, Health Insurance, Transport, SIM)');
    }

    lines.push('');

    if (forecast.monthly) {
      const m = forecast.monthly;
      const earlySuffix = m.isEarlyEstimate ? ' (early estimate)' : '';
      const outcomeLine =
        m.projectedDelta >= 0
          ? `Forecast: ${formatFiat(m.projectedTotal, ccy)} (${formatFiat(m.projectedDelta)} cushion)`
          : `Forecast: ${formatFiat(m.projectedTotal, ccy)} (projected ${formatFiat(Math.abs(m.projectedDelta))} OVER)`;

      lines.push(`Monthly Budget (${m.monthLabel}) — ${verdictLabel(m.verdict)}${earlySuffix}`);
      lines.push(
        `Spent: ${formatFiat(m.actualSpent)} / ${formatFiat(m.limit, ccy)} (${m.percentUsed.toFixed(0)}%)`,
      );
      if (m.reservedRemainingFixed > 0) {
        lines.push(`Reserved for unpaid fixed bills: ${formatFiat(m.reservedRemainingFixed, ccy)}`);
      }
      if (m.actualOneOffLumpySpent > 0) {
        lines.push(
          `One-off flights/lodging: ${formatFiat(m.actualOneOffLumpySpent, ccy)} (excluded from variable pace)`,
        );
      }
      lines.push(
        `Variable pace: ${formatFiat(m.dailyVariableBurnRate)}/day (last 7d: ${formatFiat(m.recent7dVariableRate)}/day)`,
      );
      lines.push(outcomeLine);
      lines.push(
        `Safe daily variable spend: ${formatFiat(m.safeDailyVariable, ccy)}/day (${m.daysRemaining}d left)`,
      );
      if (m.runwayDate) {
        lines.push(`Monthly runway runs out: ${m.runwayDate}`);
      }
    } else {
      lines.push('Monthly Budget: not set (tap Set Monthly)');
    }

    lines.push('');

    if (forecast.total) {
      const t = forecast.total;
      const earlySuffix = t.isEarlyEstimate ? ' (early estimate)' : '';
      const outcomeLine =
        t.projectedDelta >= 0
          ? `Forecast: ${formatFiat(t.projectedTotal, ccy)} (will make it, ~${formatFiat(t.projectedDelta)} cushion)`
          : `Forecast: ${formatFiat(t.projectedTotal, ccy)} (projected ${formatFiat(Math.abs(t.projectedDelta))} SHORT)`;

      lines.push(`Total Budget (${t.startDate} to ${t.endDate}) — ${verdictLabel(t.verdict)}${earlySuffix}`);
      lines.push(
        `Spent: ${formatFiat(t.actualSpent)} / ${formatFiat(t.limit, ccy)} (${t.percentUsed.toFixed(0)}%)`,
      );
      if (t.reservedRemainingFixed > 0) {
        lines.push(`Reserved for upcoming fixed bills: ${formatFiat(t.reservedRemainingFixed, ccy)}`);
      }
      if (t.actualOneOffLumpySpent > 0) {
        lines.push(
          `One-off flights/lodging: ${formatFiat(t.actualOneOffLumpySpent, ccy)} (excluded from variable pace)`,
        );
      }
      lines.push(
        `Variable pace: ${formatFiat(t.dailyVariableBurnRate)}/day (last 7d: ${formatFiat(t.recent7dVariableRate)}/day)`,
      );
      lines.push(outcomeLine);
      lines.push(
        `Safe daily variable spend: ${formatFiat(t.safeDailyVariable, ccy)}/day (${t.daysRemaining}d left)`,
      );
      if (t.runwayDate) {
        lines.push(`Runway runs out: ${t.runwayDate} (before ${t.endDate})`);
      } else {
        lines.push(`Runway: covers full stay through ${t.endDate}`);
      }
    } else if (forecast.config.totalLimit && (!forecast.config.startDate || !forecast.config.endDate)) {
      lines.push(
        `Total Budget: ${formatFiat(forecast.config.totalLimit, ccy)} — set Start & End dates to enable forecast.`,
      );
    } else {
      lines.push('Total Budget: not set (tap Set Total and Set Dates)');
    }

    return lines.join('\n');
  }

  formatCompactPacingBlock(forecast: BudgetForecast): string | null {
    if (!forecast.monthly && !forecast.total) return null;
    const ccy = forecast.config.currency;
    const lines: string[] = ['Budget pacing:'];

    if (forecast.monthly) {
      const m = forecast.monthly;
      const earlyTag = m.isEarlyEstimate ? ', early estimate' : '';
      const deltaStr =
        m.projectedDelta >= 0
          ? `+${formatFiat(m.projectedDelta, undefined, 0)} cushion`
          : `-${formatFiat(Math.abs(m.projectedDelta), undefined, 0)} over`;
      lines.push(
        `- Month (${m.monthLabel}) [${verdictLabel(m.verdict)}${earlyTag}]: ${formatFiat(m.actualSpent)}/${formatFiat(m.limit, ccy, 0)} (${deltaStr}) | Safe: ${formatFiat(m.safeDailyVariable)}/day`,
      );
    }

    if (forecast.total) {
      const t = forecast.total;
      const earlyTag = t.isEarlyEstimate ? ', early estimate' : '';
      const runwayNote = t.runwayDate ? `runway ends ${t.runwayDate}` : `covers to ${t.endDate}`;
      lines.push(
        `- Total [${verdictLabel(t.verdict)}${earlyTag}]: ${formatFiat(t.actualSpent)}/${formatFiat(t.limit, ccy, 0)} (${runwayNote}) | Safe: ${formatFiat(t.safeDailyVariable)}/day`,
      );
    }

    return lines.join('\n');
  }
}
