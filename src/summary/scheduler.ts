import { Cron } from 'croner';
import type { BudgetService } from '../budget/budgetService.js';
import type { IngestionService } from '../pipeline/ingestionService.js';
import { formatDateTimeInTimezone, type SummaryService } from './summaryService.js';

export class TrackerScheduler {
  private dailySummaryJob: Cron | null = null;
  private periodicSyncJob: Cron | null = null;

  constructor(
    private readonly ingestion: IngestionService,
    private readonly summaryService: SummaryService,
    private readonly notifyUser: (text: string) => Promise<void>,
    private readonly budgetService?: BudgetService,
  ) {}

  start(): void {
    this.scheduleDailySummary();
    this.schedulePeriodicSync();
  }

  stop(): void {
    this.dailySummaryJob?.stop();
    this.periodicSyncJob?.stop();
    this.dailySummaryJob = null;
    this.periodicSyncJob = null;
  }

  rescheduleDailySummary(): void {
    this.dailySummaryJob?.stop();
    this.scheduleDailySummary();
  }

  reschedulePeriodicSync(): void {
    this.periodicSyncJob?.stop();
    this.schedulePeriodicSync();
  }

  rescheduleAll(): void {
    this.rescheduleDailySummary();
    this.reschedulePeriodicSync();
  }

  getNextSummaryRun(): string | null {
    const next = this.dailySummaryJob?.nextRun();
    return next ? next.toISOString() : null;
  }

  getNextSummaryRunLocal(): string | null {
    const next = this.dailySummaryJob?.nextRun();
    return next ? formatDateTimeInTimezone(next, this.summaryService.getActiveTimezone()) : null;
  }

  private scheduleDailySummary(): void {
    const timezone = this.summaryService.getActiveTimezone();
    const { hour, minute } = this.summaryService.getDailySummaryTime();
    const expression = `${minute} ${hour} * * *`;

    this.dailySummaryJob = new Cron(expression, { timezone }, async () => {
      try {
        // Pull fresh transactions from API-enabled banks (e.g. TD Plaid), flush queued outbox rows,
        // and mirror any manual Google Sheet deletions/edits before the daily summary
        const outcomes = await this.ingestion.syncAllPullBanks();
        const outboxFlush = await this.ingestion.flushOutbox();
        await this.ingestion.syncFromSheet().catch(() => null);
        const failed = outcomes.filter((o) => !o.ok);

        const summary = this.summaryService.buildDailySummary();
        let message = this.summaryService.formatTelegramMessage(summary);

        if (this.budgetService) {
          const pacingBlock = this.budgetService.formatCompactPacingBlock(
            this.budgetService.getForecast(summary.date),
          );
          if (pacingBlock) {
            message += `\n\n${pacingBlock}`;
          }
        }

        const warnings = failed.map((f) => `- ${f.displayName}: ${f.error ?? 'sync error'}`);
        if (outboxFlush.remainingCount > 0) {
          warnings.push(
            `- Google Sheets outbox: ${outboxFlush.remainingCount} transaction(s) queued (${outboxFlush.error ?? 'pending retry'})`,
          );
        }
        if (warnings.length > 0) {
          message += `\n\nSync warnings:\n${warnings.join('\n')}`;
        }

        await this.notifyUser(message);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await this.notifyUser(`Daily summary failed: ${msg}`).catch(() => {});
      }
    });
  }

  private schedulePeriodicSync(): void {
    const interval = Math.max(5, this.summaryService.getAutoSyncIntervalMinutes());
    const expression =
      interval >= 60 ? `0 */${Math.max(1, Math.round(interval / 60))} * * *` : `*/${interval} * * * *`;

    this.periodicSyncJob = new Cron(expression, async () => {
      try {
        const outcomes = await this.ingestion.syncAllPullBanks();
        await this.ingestion.flushOutbox();
        for (const outcome of outcomes) {
          if (!outcome.ok) {
            await this.notifyUser(
              `Auto-sync alert for ${outcome.displayName}: ${outcome.error}\nIf ${outcome.displayName} requires re-authentication, run /link_${outcome.bank}.`,
            );
          }
        }
        if (this.budgetService && outcomes.some((o) => o.ok && (o.summary?.insertedCount ?? 0) > 0)) {
          const alerts = this.budgetService.checkThresholdAlerts();
          if (alerts.length > 0) {
            await this.notifyUser(alerts.join('\n')).catch(() => {});
          }
        }
      } catch {
        // Logged internally; avoid noisy duplicate alerts on transient network blips
      }
    });
  }
}
