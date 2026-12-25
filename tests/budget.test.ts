import { describe, expect, it } from 'vitest';
import { categorizeMerchant } from '../src/banks/categorize.js';
import {
  BudgetService,
  classifyTransactionBucket,
  countUpcomingMonthlyBillingDates,
} from '../src/budget/budgetService.js';
import { TrackerStore } from '../src/db/store.js';
import { SummaryService } from '../src/summary/summaryService.js';
import type { EnrichedTransaction } from '../src/types/transaction.js';

function makeTx(
  overrides: Partial<EnrichedTransaction> & {
    fingerprint: string;
    date: string;
    merchant: string;
    amountCad: number;
    amountUsd?: number;
  },
): EnrichedTransaction {
  const category = overrides.category ?? categorizeMerchant(overrides.merchant);
  return {
    fingerprint: overrides.fingerprint,
    date: overrides.date,
    occurredAt: `${overrides.date}T12:00:00.000Z`,
    bank: overrides.bank ?? 'td',
    cardLabel: overrides.cardLabel ?? 'TD Visa',
    merchant: overrides.merchant,
    category,
    originalAmount: overrides.originalAmount ?? overrides.amountCad,
    originalCurrency: overrides.originalCurrency ?? 'CAD',
    direction: overrides.direction ?? 'expense',
    amountUsd: overrides.amountUsd ?? Math.round(overrides.amountCad * 0.72 * 100) / 100,
    amountCad: overrides.amountCad,
    fxRateDate: overrides.date,
    source: overrides.source ?? 'plaid_sync',
  };
}

describe('Budget pacing, fixed-bill reservation, runway, and alerts', () => {
  it('separates monthly fixed bills from everyday variable spend so Day-1 rent does not distort projections', () => {
    const store = new TrackerStore(':memory:');
    const summaryService = new SummaryService(store);
    const budget = new BudgetService(store, summaryService);

    budget.setCurrency('CAD');
    budget.setMonthlyLimit(2000, 'CAD');
    budget.setTotalLimit(6000, 'CAD');
    budget.setDateRange('2027-01-01', '2027-03-31');
    budget.upsertFixedBill('Rent', 900);
    budget.upsertFixedBill('Health Insurance', 80);
    budget.upsertFixedBill('Transport', 100);
    budget.upsertFixedBill('SIM Card', 40);
    // Planned monthly fixed = 1120 CAD

    // On Jan 2: Rent ($900) and STM Opus ($100) paid + $50 everyday variable spend over 2 days ($25/day)
    store.insertTransaction(
      makeTx({ fingerprint: 'tx-rent', date: '2027-01-01', merchant: 'MONTREAL RENT LEASE', amountCad: 900 }),
    );
    store.insertTransaction(
      makeTx({ fingerprint: 'tx-stm', date: '2027-01-01', merchant: 'STM OPUS MONTHLY', amountCad: 100 }),
    );
    store.insertTransaction(
      makeTx({ fingerprint: 'tx-food1', date: '2027-01-01', merchant: 'IGA GROCERY', amountCad: 30 }),
    );
    store.insertTransaction(
      makeTx({ fingerprint: 'tx-food2', date: '2027-01-02', merchant: 'TIM HORTONS', amountCad: 20 }),
    );

    const forecast = budget.getForecast('2027-01-02');
    expect(forecast.monthly).not.toBeNull();
    expect(forecast.total).not.toBeNull();

    // Monthly: $1050 actual ($1000 fixed + $50 var), $120 unpaid fixed reserved (Health $80 + SIM $40)
    // Day 1-3 warmup (day 2): weight 2/4=0.5 * $25 observed + 0.5 * ($880/31) planned = $26.69/day
    // Projected = 1050 + 120 + (26.69 * 29) = $1944.01 (ON_TRACK, early estimate)
    const m = forecast.monthly!;
    expect(m.actualFixedSpent).toBe(1000);
    expect(m.actualVariableSpent).toBe(50);
    expect(m.reservedRemainingFixed).toBe(120);
    expect(m.isEarlyEstimate).toBe(true);
    expect(m.dailyVariableBurnRate).toBe(26.69);
    expect(m.projectedTotal).toBe(1944.01);
    expect(m.verdict).toBe('ON_TRACK');
    expect(m.runwayDate).toBeNull();

    // Total stay (Jan 1 - Mar 31 = 90 days, 2 elapsed, 88 remaining):
    // Upcoming 1st-of-month dates after Jan 2 up to Mar 31 = Feb 1 & Mar 1 (2 months * 1120 = 2240) + 120 remaining Jan = 2360 reserved
    // Warmup day 2: 0.5 * $25 + 0.5 * ($2640/90) = $27.17/day -> projected = 1050 + 2360 + (27.17 * 88) = $5800.96
    const t = forecast.total!;
    expect(countUpcomingMonthlyBillingDates('2027-01-02', '2027-03-31')).toBe(2);
    expect(t.isEarlyEstimate).toBe(true);
    expect(t.reservedRemainingFixed).toBe(2360);
    expect(t.dailyVariableBurnRate).toBe(27.17);
    expect(t.projectedTotal).toBe(5800.96);
    expect(t.willMakeIt).toBe(true);
    expect(t.verdict).toBe('ON_TRACK');
    expect(t.runwayDate).toBeNull();

    // Switching budget currency to USD recomputes cleanly using stored USD amounts
    budget.setCurrency('USD');
    const usdForecast = budget.getForecast('2027-01-02');
    expect(usdForecast.config.currency).toBe('USD');
    expect(usdForecast.monthly!.actualSpent).toBe(756); // 1050 * 0.72

    store.close();
  });

  it('weights recent 7-day acceleration and calculates an exact runwayDate when on pace to run out early', () => {
    const store = new TrackerStore(':memory:');
    const summaryService = new SummaryService(store);
    const budget = new BudgetService(store, summaryService);

    budget.setCurrency('CAD');
    budget.setMonthlyLimit(1500, 'CAD');
    budget.setTotalLimit(2500, 'CAD');
    budget.setDateRange('2027-01-01', '2027-02-28');
    budget.upsertFixedBill('Rent', 800);

    // Paid Jan rent ($800)
    store.insertTransaction(
      makeTx({ fingerprint: 'r1', date: '2027-01-01', merchant: 'LANDLORD RENT', amountCad: 800 }),
    );
    // Week 1 (Jan 1-7): calm $10/day
    for (let d = 1; d <= 7; d += 1) {
      store.insertTransaction(
        makeTx({
          fingerprint: `w1-${d}`,
          date: `2027-01-0${d}`,
          merchant: 'COFFEE SHOP',
          amountCad: 10,
        }),
      );
    }
    // Week 2 (Jan 8-14): spending jumps to $50/day
    for (let d = 8; d <= 14; d += 1) {
      store.insertTransaction(
        makeTx({
          fingerprint: `w2-${d}`,
          date: `2027-01-${String(d).padStart(2, '0')}`,
          merchant: 'RESTAURANT DINNER',
          amountCad: 50,
        }),
      );
    }

    const forecast = budget.getForecast('2027-01-14');
    // Overall var = $420 / 14 = $30/day; recent 7d = $350 / 7 = $50/day
    // Blended = 0.7*50 + 0.3*30 = $44/day
    expect(forecast.monthly!.recent7dVariableRate).toBe(50);
    expect(forecast.monthly!.dailyVariableBurnRate).toBe(44);
    expect(forecast.monthly!.verdict).toBe('AT_RISK');
    expect(forecast.monthly!.projectedTotal).toBeGreaterThan(1500);

    // Total budget ($2500) has $1220 spent + Feb 1 rent ($800) + $44/day -> runs out well before Feb 28
    expect(forecast.total!.willMakeIt).toBe(false);
    expect(forecast.total!.verdict).toBe('AT_RISK');
    expect(forecast.total!.runwayDate).not.toBeNull();
    expect(forecast.total!.runwayDate! < '2027-02-28').toBe(true);

    const report = budget.formatBudgetReport(forecast);
    expect(report).toContain('AT RISK');
    expect(report).toContain('Runway runs out:');

    store.close();
  });

  it('fires 80% and 100% threshold alerts once per period and rejects invalid budget inputs', () => {
    const store = new TrackerStore(':memory:');
    const summaryService = new SummaryService(store);
    const budget = new BudgetService(store, summaryService);

    expect(() => budget.setMonthlyLimit(0)).toThrow();
    expect(() => budget.setTotalLimit(-50)).toThrow();
    expect(() => budget.setDateRange('2027-05-01', '2027-04-01')).toThrow();
    expect(() => budget.setDateRange('2027-02-30', '2027-03-01')).toThrow();
    expect(() => budget.upsertFixedBill('', 100)).toThrow();

    budget.setMonthlyLimit(1000, 'CAD');
    budget.setTotalLimit(2000, 'CAD');
    budget.setDateRange('2027-01-01', '2027-01-31');

    // Spend $850 (85% of monthly -> triggers 80% alert once)
    store.insertTransaction(
      makeTx({ fingerprint: 'a1', date: '2027-01-10', merchant: 'STORE A', amountCad: 850 }),
    );
    const firstAlerts = budget.checkThresholdAlerts('2027-01-10');
    expect(firstAlerts).toHaveLength(1);
    expect(firstAlerts[0]).toContain('85%');

    // Re-checking does not spam
    expect(budget.checkThresholdAlerts('2027-01-10')).toHaveLength(0);

    // Spend another $250 (total $1100 -> 110% of monthly -> triggers 100% alert once)
    store.insertTransaction(
      makeTx({ fingerprint: 'a2', date: '2027-01-11', merchant: 'STORE B', amountCad: 250 }),
    );
    const overAlerts = budget.checkThresholdAlerts('2027-01-11');
    expect(overAlerts).toHaveLength(1);
    expect(overAlerts[0]).toContain('over budget');
    expect(budget.checkThresholdAlerts('2027-01-11')).toHaveLength(0);

    // Forecast reflects OVER_BUDGET
    expect(budget.getForecast('2027-01-11').monthly!.verdict).toBe('OVER_BUDGET');

    store.close();
  });

  it('keeps unpaid Rent reserved after a $1,100 flight, prevents Day-1 grocery false alarms, and fires committed 80% alerts', () => {
    const store = new TrackerStore(':memory:');
    const budget = new BudgetService(store, new SummaryService(store));

    budget.setCurrency('CAD');
    budget.setMonthlyLimit(2500, 'CAD');
    budget.upsertFixedBill('Rent', 900);

    // Day-1 $120 grocery run stays ON_TRACK under warmup blending and labels early estimate
    store.insertTransaction(
      makeTx({ fingerprint: 'day1-groc', date: '2027-01-01', merchant: 'IGA GROCERY', amountCad: 120 }),
    );
    const day1 = budget.getForecast('2027-01-01');
    expect(day1.monthly!.isEarlyEstimate).toBe(true);
    expect(day1.monthly!.verdict).toBe('ON_TRACK');
    expect(budget.formatBudgetReport(day1)).toContain('(early estimate)');

    // $1,100 Air Canada flight is one-off lumpy and must NOT cancel out $900 unpaid Rent
    store.insertTransaction(
      makeTx({
        fingerprint: 'ac-flight',
        date: '2027-01-02',
        merchant: 'AIR CANADA FLIGHT',
        category: 'Flights & Travel',
        amountCad: 1100,
      }),
    );
    const afterFlight = budget.getForecast('2027-01-02');
    expect(afterFlight.monthly!.actualFixedSpent).toBe(0);
    expect(afterFlight.monthly!.actualOneOffLumpySpent).toBe(1100);
    expect(afterFlight.monthly!.actualVariableSpent).toBe(120);
    expect(afterFlight.monthly!.reservedRemainingFixed).toBe(900);
    expect(afterFlight.monthly!.actualSpent).toBe(1220);

    // Committed spend = $1,220 actual + $900 unpaid Rent = $2,120 / $2,500 = 84.8% (rounds to 85%) -> triggers 80% alert once
    const alerts = budget.checkThresholdAlerts('2027-01-02');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain('85% committed');
    expect(alerts[0]).toContain('$1,220.00 CAD actual + $900.00 CAD reserved fixed');
    expect(budget.checkThresholdAlerts('2027-01-02')).toHaveLength(0);

    store.close();
  });

  it('converts budget limits and fixed bills on currency toggle and honors setTransactionFixedOverride', () => {
    const store = new TrackerStore(':memory:');
    const budget = new BudgetService(store, new SummaryService(store));

    budget.setCurrency('CAD');
    budget.setMonthlyLimit(2000, 'CAD');
    budget.setTotalLimit(6000, 'CAD');
    budget.upsertFixedBill('Rent', 900);
    budget.upsertFixedBill('SIM Card', 40);

    const converted = budget.convertBudgetCurrency('USD', 0.72);
    expect(converted).toEqual({
      currency: 'USD',
      monthlyLimit: 1440,
      totalLimit: 4320,
      startDate: null,
      endDate: null,
      fixedBills: [
        { name: 'Rent', amount: 648 },
        { name: 'SIM Card', amount: 28.8 },
      ],
    });
    // Switching to the active currency must be a no-op
    expect(budget.convertBudgetCurrency('USD', 1.5).monthlyLimit).toBe(1440);

    // Personal landlord e-Transfer starts variable until overridden via setTransactionFixedOverride
    store.insertTransaction(
      makeTx({
        fingerprint: 'tx-landlord',
        date: '2027-01-01',
        merchant: 'JEAN-LUC TREMBLAY',
        category: 'Other',
        amountCad: 900,
        amountUsd: 648,
      }),
    );
    const before = store.getRecentTransactions(1)[0]!;
    expect(classifyTransactionBucket(before, converted.fixedBills)).toBe('variable');
    expect(budget.getForecast('2027-01-02').monthly!.reservedRemainingFixed).toBe(676.8);

    expect(store.setTransactionFixedOverride('tx-landlord', true)).toBe(true);
    const after = store.getRecentTransactions(1)[0]!;
    expect(after.isFixedOverride).toBe(true);
    expect(classifyTransactionBucket(after, converted.fixedBills)).toBe('recurring_fixed');
    const forecast = budget.getForecast('2027-01-02');
    expect(forecast.monthly!.actualFixedSpent).toBe(648);
    expect(forecast.monthly!.reservedRemainingFixed).toBe(28.8);

    store.close();
  });
});
