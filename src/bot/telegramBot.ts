import { Bot, type Context, InlineKeyboard, Keyboard } from 'grammy';
import { createSignedLinkToken, isAllowedTelegramUser } from '../auth/guard.js';
import type { BankStrategyFactory } from '../banks/factory.js';
import type { TdPlaidGateway } from '../banks/td/plaidClient.js';
import type { BudgetCurrency, BudgetService } from '../budget/budgetService.js';
import type { TrackerStore } from '../db/store.js';
import type { FxConverter } from '../fx/converter.js';
import {
  SETTING_SHEET_ID,
  SETTING_SHEET_TITLE,
  type IngestionService,
} from '../pipeline/ingestionService.js';
import { extractSpreadsheetId, type ExpenseLedger } from '../sheets/googleSheets.js';
import type { TrackerScheduler } from '../summary/scheduler.js';
import {
  formatCurrencyAmount,
  formatDateInTimezone,
  formatDateTimeInTimezone,
  formatFiat,
  isValidCalendarDate,
  isValidTimezone,
  parseSummaryTime,
  parseSyncIntervalMinutes,
  type SummaryService,
} from '../summary/summaryService.js';
import type { BankCode, EnrichedTransaction, StoredTransaction } from '../types/transaction.js';

const PRESET_TIMEZONES: Array<{ label: string; tz: string }> = [
  { label: 'Montreal', tz: 'America/Montreal' },
  { label: 'Vancouver', tz: 'America/Vancouver' },
  { label: 'Phnom Penh', tz: 'Asia/Phnom_Penh' },
  { label: 'Tokyo', tz: 'Asia/Tokyo' },
  { label: 'London', tz: 'Europe/London' },
];

const PRESET_SUMMARY_TIMES = ['19:00', '20:00', '21:00', '22:00'];
const PRESET_SYNC_INTERVALS = [30, 60, 120, 240];
const PRESET_FIXED_BILLS = ['Rent', 'Health Insurance', 'Transport', 'SIM Card'];

export const MENU_BUTTONS = {
  TODAY: 'Today',
  BUDGET: 'Budget',
  DASHBOARD: 'Dashboard',
  RECENT: 'Recent',
  SYNC: 'Sync',
  STATUS: 'Status',
  SETTINGS: 'Settings',
  SET_SHEET: 'Set Sheet',
  LINK_TD: 'Link TD',
  LINK_BMO: 'Link BMO',
  LINK_RBC: 'Link RBC',
  SHORTCUTS: 'Shortcuts',
  HELP: 'Help',
} as const;

export const BOT_COMMANDS = [
  { command: 'menu', description: 'Show the quick-tap button menu' },
  { command: 'dashboard', description: 'Open the live expense & budget dashboard' },
  { command: 'today', description: 'Today spending summary in USD and CAD' },
  { command: 'budget', description: 'Monthly & total budget pacing and runway' },
  { command: 'recent', description: 'Last 5 logged transactions (Count/Ignore/Fixed)' },
  { command: 'sync', description: 'Sync connected banks and flush Sheets outbox' },
  { command: 'status', description: 'Show sheet, settings, and sync status' },
  { command: 'settings', description: 'Configure timezone, summary time, and sync interval' },
  { command: 'set_sheet', description: 'Connect a Google Sheet by link' },
  { command: 'link_td', description: 'Connect TD Canada via free Plaid link' },
  { command: 'link_bmo', description: 'Connect BMO via free Plaid link' },
  { command: 'link_rbc', description: 'Connect RBC via free Plaid link' },
  { command: 'shortcuts', description: 'Private iPhone Shortcuts setup page' },
  { command: 'summary', description: 'Spending summary for YYYY-MM-DD' },
  { command: 'help', description: 'Setup guide and command list' },
] as const;

export function buildMainMenuKeyboard(): Keyboard {
  return new Keyboard()
    .text(MENU_BUTTONS.TODAY)
    .text(MENU_BUTTONS.BUDGET)
    .row()
    .text(MENU_BUTTONS.DASHBOARD)
    .text(MENU_BUTTONS.RECENT)
    .row()
    .text(MENU_BUTTONS.SYNC)
    .text(MENU_BUTTONS.STATUS)
    .row()
    .text(MENU_BUTTONS.SETTINGS)
    .text(MENU_BUTTONS.SET_SHEET)
    .row()
    .text(MENU_BUTTONS.LINK_TD)
    .text(MENU_BUTTONS.LINK_BMO)
    .text(MENU_BUTTONS.LINK_RBC)
    .row()
    .text(MENU_BUTTONS.SHORTCUTS)
    .text(MENU_BUTTONS.HELP)
    .resized()
    .persistent();
}

export function formatSingleTransactionAlert(
  tx: EnrichedTransaction | StoredTransaction,
  options?: { queued?: boolean; budgetAlerts?: string[] },
): string {
  const isExcluded = 'isExcluded' in tx && tx.isExcluded === true;
  const isFixed = 'isFixedOverride' in tx && tx.isFixedOverride === true;
  const sign = tx.direction === 'refund' ? '-' : '';
  const prefix = isExcluded ? '[IGNORED]' : 'Logged';
  const queuedNote = !isExcluded && options?.queued ? ' [queued]' : '';
  const statusLabel = isExcluded
    ? 'Ignored (not counted in budget or Sheet)'
    : isFixed
      ? 'Counted (marked fixed)'
      : 'Counted';

  const lines = [
    `${prefix} [${tx.bank.toUpperCase()}] ${tx.merchant}: ${sign}${formatCurrencyAmount(Math.abs(tx.originalAmount), tx.originalCurrency)} (${formatFiat(tx.amountUsd, 'USD')} / ${formatFiat(tx.amountCad, 'CAD')})${queuedNote}`,
    `${tx.date} | ${tx.category} | Status: ${statusLabel}`,
  ];
  if (options?.budgetAlerts && options.budgetAlerts.length > 0 && !isExcluded) {
    lines.push('', ...options.budgetAlerts);
  }
  return lines.join('\n');
}

export function buildTransactionAlertKeyboard(
  transactions: Array<EnrichedTransaction | StoredTransaction>,
): InlineKeyboard | undefined {
  if (transactions.length === 0) return undefined;
  const kb = new InlineKeyboard();
  if (transactions.length === 1) {
    const tx = transactions[0]!;
    const fp = tx.fingerprint.slice(0, 24);
    const isExcluded = 'isExcluded' in tx && tx.isExcluded === true;
    const isFixed = 'isFixedOverride' in tx && tx.isFixedOverride === true;
    kb.text(isExcluded ? 'Count again' : 'Ignore (duplicate)', `tx_excl:${fp}`);
    kb.text(isFixed ? 'Unmark fixed' : 'Mark fixed', `tx_fix:${fp}`);
    return kb;
  }

  transactions.slice(0, 5).forEach((tx, idx) => {
    const fp = tx.fingerprint.slice(0, 24);
    const isExcluded = 'isExcluded' in tx && tx.isExcluded === true;
    const shortMerchant = tx.merchant.slice(0, 18);
    kb.text(
      isExcluded ? `Count #${idx + 1}: ${shortMerchant}` : `Ignore #${idx + 1}: ${shortMerchant}`,
      `tx_excl:${fp}`,
    );
    if (idx < Math.min(transactions.length, 5) - 1) {
      kb.row();
    }
  });
  return kb;
}

export async function registerBotMenu(bot: Bot): Promise<void> {
  await bot.api.setMyCommands([...BOT_COMMANDS]);
  await bot.api.setChatMenuButton({ menu_button: { type: 'commands' } });
}

const PENDING_INPUT_TTL_MS = 10 * 60 * 1000;

type PendingInputPayload =
  | { kind: 'sheet_url' }
  | { kind: 'monthly_budget' }
  | { kind: 'total_budget' }
  | { kind: 'budget_dates' }
  | { kind: 'fixed_bill_amount'; billName: string }
  | { kind: 'custom_fixed_bill' };

type PendingInput = (PendingInputPayload & { expiresAt: number }) | null;

export function parseAmountAndOptionalCurrency(
  raw: string,
): { amount: number; currency?: BudgetCurrency } | null {
  let s = raw.trim();
  if (!s) return null;

  let currency: BudgetCurrency | undefined;
  const prefixMatch = s.match(/^(CAD|USD|CA\$|US\$)\s*/i);
  if (prefixMatch) {
    currency = prefixMatch[1]!.toUpperCase().startsWith('US') ? 'USD' : 'CAD';
    s = s.slice(prefixMatch[0].length).trim();
  }

  const suffixMatch = s.match(/\s*(CAD|USD|CA\$|US\$)$/i);
  if (suffixMatch) {
    const suffixCcy: BudgetCurrency = suffixMatch[1]!.toUpperCase().startsWith('US') ? 'USD' : 'CAD';
    if (currency && currency !== suffixCcy) return null;
    currency = suffixCcy;
    s = s.slice(0, s.length - suffixMatch[0].length).trim();
  }

  s = s.replace(/^\$\s*/, '').replace(/\s*\$$/, '').trim();

  let multiplier = 1;
  if (/k$/i.test(s)) {
    multiplier = 1000;
    s = s.slice(0, -1).trim();
  }

  const numericStr = s
    .replace(/(\d)[,\s_]+(?=\d{3}(?:\b|[.,\s_]|$))/g, '$1')
    .replace(/,/g, '');
  if (!/^\d+(?:\.\d{1,2})?$/.test(numericStr)) {
    return null;
  }

  const amount = Math.round(Number(numericStr) * multiplier * 100) / 100;
  if (!Number.isFinite(amount) || amount <= 0 || amount > 1_000_000_000) {
    return null;
  }
  return { amount, currency };
}

function parseDateRangeInput(raw: string): { startDate: string; endDate: string } | null {
  const dates = raw.match(/\d{4}-\d{2}-\d{2}/g);
  if (!dates || dates.length !== 2) return null;
  return { startDate: dates[0]!, endDate: dates[1]! };
}

function parseCustomBillInput(raw: string): { name: string; amount: number } | null {
  const match = raw
    .trim()
    .match(/^(.+?)\s+(?:CA\$|US\$|\$)?\s*(\d[\d,]*(?:\.\d{1,2})?)\s*(?:CAD|USD)?$/i);
  if (!match) return null;
  const name = match[1]!.trim();
  const amount = Number(match[2]!.replace(/,/g, ''));
  if (!name || !Number.isFinite(amount) || amount <= 0) return null;
  return { name, amount };
}

export interface TelegramBotDeps {
  botToken: string;
  allowedUserId: number;
  apiAuthToken: string;
  publicBaseUrl: string;
  store: TrackerStore;
  ledger: ExpenseLedger;
  factory: BankStrategyFactory;
  ingestion: IngestionService;
  summaryService: SummaryService;
  budgetService?: BudgetService;
  fx?: FxConverter;
  plaid: TdPlaidGateway;
  getScheduler: () => TrackerScheduler | null;
}

function formatNextSummaryLocal(nextRunIso: string | null | undefined, tz: string): string | null {
  if (!nextRunIso) return null;
  const dt = new Date(nextRunIso);
  if (Number.isNaN(dt.getTime())) return null;
  return formatDateTimeInTimezone(dt, tz);
}

export function createTelegramBot(deps: TelegramBotDeps): Bot {
  const bot = new Bot(deps.botToken);
  const mainMenu = buildMainMenuKeyboard();
  let pendingInput: PendingInput = null;

  const setPendingInput = (payload: PendingInputPayload): void => {
    pendingInput = { ...payload, expiresAt: Date.now() + PENDING_INPUT_TTL_MS };
  };

  const getActivePendingInput = (): { state: PendingInput; expired: boolean } => {
    if (!pendingInput) return { state: null, expired: false };
    if (Date.now() > pendingInput.expiresAt) {
      pendingInput = null;
      return { state: null, expired: true };
    }
    return { state: pendingInput, expired: false };
  };

  // Strict single-user authentication middleware
  bot.use(async (ctx, next) => {
    if (!isAllowedTelegramUser(ctx.from?.id, deps.allowedUserId)) {
      return;
    }
    await next();
  });

  function renderSettingsView(): { text: string; reply_markup: InlineKeyboard } {
    const activeTz = deps.summaryService.getActiveTimezone();
    const summaryTime = deps.summaryService.getDailySummaryTime().normalized;
    const syncMinutes = deps.summaryService.getAutoSyncIntervalMinutes();
    const sheetTitle = deps.store.getSetting(SETTING_SHEET_TITLE);
    const sheetId = deps.store.getSetting(SETTING_SHEET_ID);
    const nextRunLocal = formatNextSummaryLocal(deps.getScheduler()?.getNextSummaryRun(), activeTz);

    const kb = new InlineKeyboard();
    PRESET_TIMEZONES.forEach((preset, idx) => {
      const marker = preset.tz === activeTz ? '• ' : '';
      kb.text(`${marker}${preset.label}`, `set_tz:${preset.tz}`);
      if (idx === 1 || idx === 4) kb.row();
    });
    kb.row();
    PRESET_SUMMARY_TIMES.forEach((time) => {
      const marker = time === summaryTime ? '• ' : '';
      kb.text(`${marker}${time}`, `set_time:${time}`);
    });
    kb.row();
    PRESET_SYNC_INTERVALS.forEach((mins) => {
      const label = mins >= 60 ? `${mins / 60}h` : `${mins}m`;
      const marker = mins === syncMinutes ? '• ' : '';
      kb.text(`${marker}Sync ${label}`, `set_sync:${mins}`);
    });

    const text = [
      'App Settings',
      `Timezone: ${activeTz}`,
      `Daily summary time: ${summaryTime}`,
      `Auto-sync interval: every ${syncMinutes} min`,
      `Google Sheet: ${sheetId ? `${sheetTitle ?? 'Connected'} (${sheetId})` : 'Not set (tap Set Sheet)'}`,
      ...(nextRunLocal ? [`Next summary: ${nextRunLocal}`] : []),
      '',
      'Tap a button below, or set any custom value:',
      '/timezone America/Montreal',
      '/summary_time 20:00',
      '/sync_interval 120',
    ].join('\n');

    return { text, reply_markup: kb };
  }

  function renderBudgetView(): { text: string; reply_markup: InlineKeyboard } {
    const budgetService = deps.budgetService!;
    const forecast = budgetService.getForecast();
    const nextCurrency: BudgetCurrency = forecast.config.currency === 'CAD' ? 'USD' : 'CAD';

    const kb = new InlineKeyboard()
      .text('Set Monthly', 'budget:prompt_monthly')
      .text('Set Total', 'budget:prompt_total')
      .row()
      .text('Set Dates', 'budget:prompt_dates')
      .text(`Currency: ${forecast.config.currency} -> ${nextCurrency}`, `budget:currency:${nextCurrency}`)
      .row()
      .text('Fixed Bills', 'budget:fixed_menu')
      .text('Refresh', 'budget:refresh');

    return {
      text: budgetService.formatBudgetReport(forecast),
      reply_markup: kb,
    };
  }

  function renderFixedBillsView(): { text: string; reply_markup: InlineKeyboard } {
    const budgetService = deps.budgetService!;
    const config = budgetService.getConfig();
    const totalFixed = config.fixedBills.reduce((sum, b) => sum + b.amount, 0);

    const lines = [
      `Monthly Fixed Bills (${config.currency})`,
      `Total reserved each month: ${formatFiat(totalFixed, config.currency)}`,
      '',
    ];

    if (config.fixedBills.length === 0) {
      lines.push('No fixed bills set yet. Tap a preset below to add one:');
    } else {
      for (const bill of config.fixedBills) {
        lines.push(`- ${bill.name}: ${formatFiat(bill.amount, config.currency)}/mo`);
      }
      lines.push('', 'Tap a preset to update it, or tap Remove to delete:');
    }

    const kb = new InlineKeyboard();
    PRESET_FIXED_BILLS.forEach((name, idx) => {
      kb.text(`Set ${name}`, `budget:fixed_preset:${idx}`);
      if (idx % 2 === 1) kb.row();
    });
    kb.text('Add Custom Bill', 'budget:fixed_custom').row();

    config.fixedBills.forEach((bill, idx) => {
      kb.text(`Remove ${bill.name}`, `budget:fixed_del:${idx}`);
      if (idx % 2 === 1 || idx === config.fixedBills.length - 1) kb.row();
    });

    kb.text('Back to Budget', 'budget:refresh');

    return { text: lines.join('\n'), reply_markup: kb };
  }

  async function handleHelp(ctx: Context): Promise<void> {
    pendingInput = null;
    const email = deps.ledger.serviceAccountEmail ?? 'your configured service account';
    const sheetId = deps.store.getSetting(SETTING_SHEET_ID);
    const lines = [
      'Trip Expense Tracker (Single-User Mode)',
      '',
      'Use the menu buttons below or the bottom-left / Menu.',
      '',
      'Quick setup:',
      `1. Share a Google Sheet (Editor access) with:\n   ${email}`,
      '2. Tap Set Sheet and paste your Google Sheet link.',
      '3. Tap Budget to set your monthly budget, total budget, dates, and fixed bills.',
      '4. Tap Settings to adjust timezone or summary time anytime.',
      '5. Tap Link TD, Link BMO, or Link RBC when your Canadian bank cards are ready.',
      '',
      sheetId
        ? `Active sheet: https://docs.google.com/spreadsheets/d/${sheetId}/edit`
        : 'Active sheet: not configured yet.',
    ];
    await ctx.reply(lines.join('\n'), { reply_markup: mainMenu });
  }

  async function handleConnectSheet(ctx: Context, rawUrl: string): Promise<void> {
    const spreadsheetId = extractSpreadsheetId(rawUrl);
    if (!spreadsheetId) {
      await ctx.reply(
        'Could not parse a Google Sheet ID from that link. Paste a full Google Sheets URL or tap Cancel.',
        { reply_markup: mainMenu },
      );
      return;
    }

    pendingInput = null;
    await ctx.reply('Checking access and setting up Transactions + Summary tabs...', {
      reply_markup: mainMenu,
    });
    try {
      const result = await deps.ledger.initializeSheet(spreadsheetId);
      deps.store.setSetting(SETTING_SHEET_ID, result.spreadsheetId);
      deps.store.setSetting(SETTING_SHEET_TITLE, result.title);
      deps.store.seedSheetFingerprints(result.existingFingerprints);

      const outboxFlush =
        deps.store.getUnsyncedCount() > 0 ? await deps.ingestion.flushOutbox() : null;

      await ctx.reply(
        [
          `Connected to "${result.title}".`,
          `Link: ${result.url}`,
          `Existing logged rows found: ${result.existingFingerprints.length}`,
          ...(outboxFlush
            ? [
                `Queued outbox flushed: ${outboxFlush.flushedCount} (${outboxFlush.remainingCount} remaining)`,
              ]
            : []),
          'Ready to log ABA, TD, BMO, and RBC expenses.',
        ].join('\n'),
        { reply_markup: mainMenu },
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const email = deps.ledger.serviceAccountEmail ?? 'the service account email';
      await ctx.reply(
        `Failed to initialize Google Sheet: ${msg}\n\nMake sure the sheet is shared as Editor with:\n${email}`,
        { reply_markup: mainMenu },
      );
    }
  }

  async function handlePromptSheet(ctx: Context): Promise<void> {
    setPendingInput({ kind: 'sheet_url' });
    const email = deps.ledger.serviceAccountEmail ?? 'your configured service account';
    const cancelKb = new InlineKeyboard().text('Cancel', 'cancel_prompt');
    await ctx.reply(
      [
        'Paste your Google Sheet link in your next message.',
        '',
        `Make sure it is shared as Editor with:\n${email}`,
      ].join('\n'),
      { reply_markup: cancelKb },
    );
  }

  async function handleBudget(ctx: Context): Promise<void> {
    pendingInput = null;
    if (!deps.budgetService) {
      await ctx.reply('Budget module is not enabled.', { reply_markup: mainMenu });
      return;
    }
    await deps.ingestion.syncFromSheet().catch(() => null);
    const view = renderBudgetView();
    await ctx.reply(view.text, { reply_markup: view.reply_markup });
  }

  async function handleSync(ctx: Context): Promise<void> {
    pendingInput = null;
    const pullStrategies = deps.factory.listPullStrategies();
    if (pullStrategies.length === 0) {
      const unsyncedBefore = deps.store.getUnsyncedCount();
      const lines: string[] = [];
      if (unsyncedBefore > 0) {
        const flush = await deps.ingestion.flushOutbox();
        lines.push(
          flush.error
            ? `- Sheets outbox: ${flush.remainingCount} queued (retry failed: ${flush.error})`
            : `- Sheets outbox: flushed ${flush.flushedCount} queued transaction(s).`,
        );
      }
      const mirror = await deps.ingestion.syncFromSheet();
      if (mirror.error) {
        lines.push(`- Google Sheet mirror: failed (${mirror.error})`);
      } else if (!mirror.skipped) {
        lines.push(
          mirror.deletedCount > 0 || mirror.updatedCount > 0
            ? `- Google Sheet mirror: removed ${mirror.deletedCount} deleted row(s), updated ${mirror.updatedCount} edited row(s).`
            : '- Google Sheet mirror: up to date.',
        );
      }
      lines.push(
        '',
        'Bank connections:',
        '- ABA Bank: automatic via iOS 27 Notification Shortcut webhook.',
        '- Canadian banks (TD, BMO, RBC): run /link_td, /link_bmo, or /link_rbc to connect via Plaid Free Trial.',
      );
      await ctx.reply(lines.join('\n'), { reply_markup: mainMenu });
      return;
    }

    await ctx.reply(`Syncing ${pullStrategies.map((s) => s.displayName).join(', ')}...`, {
      reply_markup: mainMenu,
    });
    const { outcomes, outbox: flush } = await deps.ingestion.syncAllWithOutbox();
    const mirror = await deps.ingestion.syncFromSheet();
    const lines = outcomes.map((o) => {
      if (!o.ok) {
        return `- ${o.displayName}: ERROR (${o.error})`;
      }
      const s = o.summary!;
      return `- ${o.displayName}: +${s.insertedCount} new, ${s.reconciledCount} reconciled, ${s.skippedDuplicateCount} duplicates skipped`;
    });
    if (flush.flushedCount > 0 || flush.remainingCount > 0) {
      lines.push(
        flush.error
          ? `- Sheets outbox: ${flush.remainingCount} queued (retry failed: ${flush.error})`
          : `- Sheets outbox: flushed ${flush.flushedCount} queued (${flush.remainingCount} remaining)`,
      );
    }
    if (mirror.error) {
      lines.push(`- Google Sheet mirror: failed (${mirror.error})`);
    } else if (mirror.deletedCount > 0 || mirror.updatedCount > 0) {
      lines.push(
        `- Google Sheet mirror: removed ${mirror.deletedCount} deleted row(s), updated ${mirror.updatedCount} edited row(s)`,
      );
    }
    if (deps.budgetService && outcomes.some((o) => o.ok && (o.summary?.insertedCount ?? 0) > 0)) {
      const alerts = deps.budgetService.checkThresholdAlerts();
      if (alerts.length > 0) {
        lines.push('', ...alerts);
      }
    }
    await ctx.reply(lines.join('\n'), { reply_markup: mainMenu });
  }

  function renderRecentView(): { text: string; reply_markup: InlineKeyboard } | null {
    const recent = deps.store.getRecentTransactions(5);
    if (recent.length === 0) {
      return null;
    }

    const lines = [`Last ${recent.length} logged transaction(s):`];
    const kb = new InlineKeyboard();
    recent.forEach((tx, idx) => {
      const sign = tx.direction === 'refund' ? '-' : '';
      const syncState = tx.isExcluded ? 'ignored' : tx.sheetSynced ? 'synced' : 'queued';
      const fixedTag = tx.isFixedOverride ? ' [fixed]' : '';
      const fp = tx.fingerprint.slice(0, 24);
      lines.push(
        `${idx + 1}. ${tx.date} [${tx.bank.toUpperCase()}] ${tx.merchant}: ${sign}${formatCurrencyAmount(Math.abs(tx.originalAmount), tx.originalCurrency)} (${formatFiat(tx.amountUsd, 'USD')} / ${formatFiat(tx.amountCad, 'CAD')}) [${syncState}]${fixedTag}`,
      );
      kb.text(tx.isExcluded ? `Count #${idx + 1}` : `Ignore #${idx + 1}`, `recent_excl:${fp}`);
      kb.text(tx.isFixedOverride ? `Unfix #${idx + 1}` : `Fix #${idx + 1}`, `toggle_fixed:${fp}`);
      if (idx < recent.length - 1) {
        kb.row();
      }
    });

    return { text: lines.join('\n'), reply_markup: kb };
  }

  async function handleRecent(ctx: Context): Promise<void> {
    pendingInput = null;
    await deps.ingestion.syncFromSheet().catch(() => null);
    const view = renderRecentView();
    if (!view) {
      await ctx.reply('No expenses logged yet.', { reply_markup: mainMenu });
      return;
    }
    await ctx.reply(view.text, { reply_markup: view.reply_markup });
  }

  async function handleToday(ctx: Context): Promise<void> {
    pendingInput = null;
    await deps.ingestion.syncFromSheet().catch(() => null);
    const summary = deps.summaryService.buildDailySummary();
    let text = deps.summaryService.formatTelegramMessage(summary);
    if (deps.budgetService) {
      const pacingBlock = deps.budgetService.formatCompactPacingBlock(
        deps.budgetService.getForecast(summary.date),
      );
      if (pacingBlock) {
        text += `\n\n${pacingBlock}`;
      }
    }
    await ctx.reply(text, { reply_markup: mainMenu });
  }

  async function handleSettings(ctx: Context): Promise<void> {
    pendingInput = null;
    const view = renderSettingsView();
    await ctx.reply(view.text, { reply_markup: view.reply_markup });
  }

  async function handleDashboard(ctx: Context): Promise<void> {
    pendingInput = null;
    const token = createSignedLinkToken(deps.apiAuthToken, 'dashboard', 86400);
    const base = deps.publicBaseUrl.replace(/\/$/, '');
    const dashUrl = `${base}/dashboard?token=${encodeURIComponent(token)}`;
    await ctx.reply(
      [
        'Open your live Expense & Budget Dashboard (link valid for 24 hours):',
        dashUrl,
      ].join('\n'),
      { reply_markup: mainMenu },
    );
  }

  async function handleShortcuts(ctx: Context): Promise<void> {
    pendingInput = null;
    const token = createSignedLinkToken(deps.apiAuthToken, 'shortcuts-setup', 600);
    const base = deps.publicBaseUrl.replace(/\/$/, '');
    const setupUrl = `${base}/shortcuts?token=${encodeURIComponent(token)}`;
    await ctx.reply(
      [
        'Open this private iPhone setup page within 10 minutes for 1-tap copy buttons and a live /health tester:',
        setupUrl,
      ].join('\n'),
      { reply_markup: mainMenu },
    );
  }

  async function handleLinkPlaidBank(ctx: Context, bank: 'td' | 'bmo' | 'rbc'): Promise<void> {
    pendingInput = null;
    if (!deps.factory.has(bank)) {
      await ctx.reply(`Bank strategy "${bank}" is not enabled on this server.`, {
        reply_markup: mainMenu,
      });
      return;
    }
    const strategy = deps.factory.get(bank);
    if (!deps.plaid.isConfigured()) {
      await ctx.reply(
        [
          'Plaid is not configured on this server yet.',
          'Add PLAID_CLIENT_ID and PLAID_SECRET to .env using a free Plaid Trial account (US/CA, up to 10 live bank items, $0).',
        ].join('\n'),
        { reply_markup: mainMenu },
      );
      return;
    }

    const token = createSignedLinkToken(deps.apiAuthToken, `plaid-link-${bank}`, 600);
    const base = deps.publicBaseUrl.replace(/\/$/, '');
    const linkUrl = `${base}/plaid/link?token=${encodeURIComponent(token)}`;
    await ctx.reply(
      [`Open this private link within 10 minutes to connect ${strategy.displayName}:`, linkUrl].join(
        '\n',
      ),
      { reply_markup: mainMenu },
    );
  }

  async function handleStatus(ctx: Context): Promise<void> {
    pendingInput = null;
    await deps.ingestion.syncFromSheet().catch(() => null);
    const sheetId = deps.store.getSetting(SETTING_SHEET_ID);
    const sheetTitle = deps.store.getSetting(SETTING_SHEET_TITLE) ?? 'Unknown';
    const tz = deps.summaryService.getActiveTimezone();
    const summaryTime = deps.summaryService.getDailySummaryTime().normalized;
    const syncInterval = deps.summaryService.getAutoSyncIntervalMinutes();
    const totalCount = deps.store.getTotalTransactionCount();
    const excludedCount = deps.store.getExcludedTransactionCount();
    const unsyncedOutboxCount = deps.store.getUnsyncedCount();
    const latestSyncs = deps.store.getLatestSyncByBank();
    const nextRunLocal = formatNextSummaryLocal(deps.getScheduler()?.getNextSummaryRun(), tz);

    const bankLines = deps.factory.listAll().map((strategy) => {
      const last = latestSyncs[strategy.bankCode];
      const pullState = strategy.supportsScheduledPull
        ? strategy.isPullConfigured()
          ? 'API sync active'
          : 'API ready (not linked)'
        : 'webhook + statement';
      const lastStr = last
        ? `last ${last.status} at ${last.syncedAt.slice(0, 16).replace('T', ' ')}Z (+${last.insertedCount})`
        : 'no syncs yet';
      return `- ${strategy.displayName} [${strategy.bankCode}]: ${pullState}, ${lastStr}`;
    });

    const lines = [
      'Expense Tracker Status',
      `Google Sheet: ${sheetId ? `${sheetTitle} (${sheetId})` : 'Not configured'}`,
      `Timezone: ${tz}`,
      `Daily summary: ${summaryTime} (next: ${nextRunLocal ?? 'not scheduled'})`,
      `Auto-sync interval: every ${syncInterval} min`,
      `Logged transactions: ${totalCount}${excludedCount > 0 ? ` (${excludedCount} ignored)` : ''}`,
      `Unsynced Sheets outbox: ${unsyncedOutboxCount}`,
    ];

    if (deps.budgetService) {
      const b = deps.budgetService.getConfig();
      const fixedSum = b.fixedBills.reduce((s, f) => s + f.amount, 0);
      lines.push(
        `Budget (${b.currency}): monthly ${b.monthlyLimit ? formatFiat(b.monthlyLimit) : 'not set'} | total ${b.totalLimit ? formatFiat(b.totalLimit) : 'not set'} | fixed bills ${formatFiat(fixedSum)}/mo`,
      );
    }

    lines.push('', 'Bank strategies:', ...bankLines);
    await ctx.reply(lines.join('\n'), { reply_markup: mainMenu });
  }

  // Slash commands
  bot.command(['start', 'help'], handleHelp);
  bot.command('menu', async (ctx) => {
    pendingInput = null;
    await ctx.reply('Quick menu ready below.', { reply_markup: mainMenu });
  });
  bot.command('budget', handleBudget);
  bot.command('dashboard', handleDashboard);
  bot.command('set_sheet', async (ctx) => {
    const arg = ctx.match.trim();
    if (!arg) {
      await handlePromptSheet(ctx);
      return;
    }
    await handleConnectSheet(ctx, arg);
  });
  bot.command('sync', handleSync);
  bot.command('recent', handleRecent);
  bot.command('today', handleToday);
  bot.command('settings', handleSettings);
  bot.command('link_td', (ctx) => handleLinkPlaidBank(ctx, 'td'));
  bot.command('link_bmo', (ctx) => handleLinkPlaidBank(ctx, 'bmo'));
  bot.command('link_rbc', (ctx) => handleLinkPlaidBank(ctx, 'rbc'));
  bot.command('shortcuts', handleShortcuts);
  bot.command('status', handleStatus);

  bot.command('set_monthly', async (ctx) => {
    pendingInput = null;
    if (!deps.budgetService) return;
    const parsed = parseAmountAndOptionalCurrency(ctx.match);
    if (!parsed) {
      await ctx.reply('Usage: /set_monthly 1500 CAD (or tap Budget -> Set Monthly)', {
        reply_markup: mainMenu,
      });
      return;
    }
    deps.budgetService.setMonthlyLimit(parsed.amount, parsed.currency);
    const view = renderBudgetView();
    await ctx.reply(view.text, { reply_markup: view.reply_markup });
  });

  bot.command('set_total', async (ctx) => {
    pendingInput = null;
    if (!deps.budgetService) return;
    const parsed = parseAmountAndOptionalCurrency(ctx.match);
    if (!parsed) {
      await ctx.reply('Usage: /set_total 12000 CAD (or tap Budget -> Set Total)', {
        reply_markup: mainMenu,
      });
      return;
    }
    deps.budgetService.setTotalLimit(parsed.amount, parsed.currency);
    const view = renderBudgetView();
    await ctx.reply(view.text, { reply_markup: view.reply_markup });
  });

  bot.command('set_dates', async (ctx) => {
    pendingInput = null;
    if (!deps.budgetService) return;
    const parsed = parseDateRangeInput(ctx.match);
    if (!parsed) {
      await ctx.reply('Usage: /set_dates 2026-12-25 2027-06-30', { reply_markup: mainMenu });
      return;
    }
    try {
      deps.budgetService.setDateRange(parsed.startDate, parsed.endDate);
      const view = renderBudgetView();
      await ctx.reply(view.text, { reply_markup: view.reply_markup });
    } catch (err) {
      await ctx.reply(err instanceof Error ? err.message : String(err), { reply_markup: mainMenu });
    }
  });

  bot.command('set_fixed', async (ctx) => {
    pendingInput = null;
    if (!deps.budgetService) return;
    const parsed = parseCustomBillInput(ctx.match);
    if (!parsed) {
      await ctx.reply('Usage: /set_fixed Rent 900 (or tap Budget -> Fixed Bills)', {
        reply_markup: mainMenu,
      });
      return;
    }
    deps.budgetService.upsertFixedBill(parsed.name, parsed.amount);
    const view = renderFixedBillsView();
    await ctx.reply(view.text, { reply_markup: view.reply_markup });
  });

  bot.command('del_fixed', async (ctx) => {
    pendingInput = null;
    if (!deps.budgetService) return;
    const name = ctx.match.trim();
    if (!name) {
      await ctx.reply('Usage: /del_fixed Rent', { reply_markup: mainMenu });
      return;
    }
    deps.budgetService.removeFixedBill(name);
    const view = renderFixedBillsView();
    await ctx.reply(view.text, { reply_markup: view.reply_markup });
  });

  bot.command('summary', async (ctx) => {
    pendingInput = null;
    const arg = ctx.match.trim();
    if (arg && !isValidCalendarDate(arg)) {
      await ctx.reply('Usage: /summary YYYY-MM-DD (or tap Today)', { reply_markup: mainMenu });
      return;
    }
    await deps.ingestion.syncFromSheet().catch(() => null);
    const summary = deps.summaryService.buildDailySummary(arg || undefined);
    await ctx.reply(deps.summaryService.formatTelegramMessage(summary), {
      reply_markup: mainMenu,
    });
  });

  bot.command('timezone', async (ctx) => {
    pendingInput = null;
    const tz = ctx.match.trim();
    if (!tz) {
      await ctx.reply(
        `Current timezone: ${deps.summaryService.getActiveTimezone()}\nUsage: /timezone America/Montreal or tap Settings.`,
        { reply_markup: mainMenu },
      );
      return;
    }
    if (!isValidTimezone(tz)) {
      await ctx.reply(`Invalid IANA timezone "${tz}". Example: America/Montreal or Asia/Phnom_Penh`, {
        reply_markup: mainMenu,
      });
      return;
    }

    deps.summaryService.setActiveTimezone(tz);
    deps.getScheduler()?.rescheduleDailySummary();
    const nextRunLocal = formatNextSummaryLocal(deps.getScheduler()?.getNextSummaryRun(), tz);
    const summaryTime = deps.summaryService.getDailySummaryTime().normalized;

    await ctx.reply(
      `Timezone updated to ${tz}.${nextRunLocal ? `\nNext ${summaryTime} summary: ${nextRunLocal}` : ''}`,
      { reply_markup: mainMenu },
    );
  });

  bot.command('summary_time', async (ctx) => {
    pendingInput = null;
    const raw = ctx.match.trim();
    if (!raw) {
      await ctx.reply(
        `Current daily summary time: ${deps.summaryService.getDailySummaryTime().normalized}\nUsage: /summary_time 20:00 (24-hour HH:MM)`,
        { reply_markup: mainMenu },
      );
      return;
    }
    const parsed = parseSummaryTime(raw);
    if (!parsed) {
      await ctx.reply('Invalid time. Use 24-hour HH:MM format, e.g. /summary_time 20:00', {
        reply_markup: mainMenu,
      });
      return;
    }
    deps.summaryService.setDailySummaryTime(parsed.normalized);
    deps.getScheduler()?.rescheduleDailySummary();
    const tz = deps.summaryService.getActiveTimezone();
    const nextRunLocal = formatNextSummaryLocal(deps.getScheduler()?.getNextSummaryRun(), tz);
    await ctx.reply(
      `Daily summary time updated to ${parsed.normalized} (${tz}).${nextRunLocal ? `\nNext run: ${nextRunLocal}` : ''}`,
      { reply_markup: mainMenu },
    );
  });

  bot.command('sync_interval', async (ctx) => {
    pendingInput = null;
    const raw = ctx.match.trim();
    if (!raw) {
      await ctx.reply(
        `Current auto-sync interval: every ${deps.summaryService.getAutoSyncIntervalMinutes()} min\nUsage: /sync_interval 120 (5 to 1440 minutes)`,
        { reply_markup: mainMenu },
      );
      return;
    }
    const mins = parseSyncIntervalMinutes(raw);
    if (mins === null) {
      await ctx.reply('Invalid interval. Provide a whole number of minutes between 5 and 1440.', {
        reply_markup: mainMenu,
      });
      return;
    }
    deps.summaryService.setAutoSyncIntervalMinutes(mins);
    deps.getScheduler()?.reschedulePeriodicSync();
    await ctx.reply(`Auto-sync interval updated to every ${mins} minutes.`, {
      reply_markup: mainMenu,
    });
  });

  // Inline button callbacks
  bot.callbackQuery('cancel_prompt', async (ctx) => {
    pendingInput = null;
    await ctx.answerCallbackQuery({ text: 'Cancelled' });
    await ctx.editMessageText('Cancelled.').catch(() => {});
  });

  bot.callbackQuery(/^toggle_fixed:(.{1,32})$/, async (ctx) => {
    const prefix = ctx.match[1]!;
    const match = deps.store.findTransactionByPrefix(prefix);
    if (!match) {
      await ctx.answerCallbackQuery({ text: 'Transaction not found', show_alert: true });
      return;
    }
    const nextFixed = !match.isFixedOverride;
    deps.store.setTransactionFixedOverride(match.fingerprint, nextFixed);
    await ctx.answerCallbackQuery({
      text: nextFixed ? 'Marked as fixed bill' : 'Unmarked as fixed bill',
    });
    const view = renderRecentView();
    if (view) {
      await ctx.editMessageText(view.text, { reply_markup: view.reply_markup }).catch(() => {});
    }
  });

  bot.callbackQuery(/^recent_excl:(.{1,32})$/, async (ctx) => {
    const prefix = ctx.match[1]!;
    const match = deps.store.findTransactionByPrefix(prefix);
    if (!match) {
      await ctx.answerCallbackQuery({ text: 'Transaction not found', show_alert: true });
      return;
    }
    const nextExcluded = !match.isExcluded;
    deps.store.setTransactionExcluded(match.fingerprint, nextExcluded);
    const sheetSync = await deps.ingestion.syncAllToSheet();
    const note = sheetSync.error ? ' (Sheet sync pending)' : '';
    await ctx.answerCallbackQuery({
      text: `${nextExcluded ? 'Ignored duplicate' : 'Counted again'}${note}`,
    });
    const view = renderRecentView();
    if (view) {
      await ctx.editMessageText(view.text, { reply_markup: view.reply_markup }).catch(() => {});
    }
  });

  bot.callbackQuery(/^tx_excl:(.{1,32})$/, async (ctx) => {
    const prefix = ctx.match[1]!;
    const match = deps.store.findTransactionByPrefix(prefix);
    if (!match) {
      await ctx.answerCallbackQuery({ text: 'Transaction not found', show_alert: true });
      return;
    }
    const nextExcluded = !match.isExcluded;
    deps.store.setTransactionExcluded(match.fingerprint, nextExcluded);
    const sheetSync = await deps.ingestion.syncAllToSheet();
    const updated = deps.store.getTransactionByFingerprint(match.fingerprint) ?? {
      ...match,
      isExcluded: nextExcluded,
    };

    const note = sheetSync.error ? ' (Sheet retry on /sync)' : '';
    await ctx.answerCallbackQuery({
      text: `${nextExcluded ? 'Ignored (not counted)' : 'Counted again'}${note}`,
    });

    // If this was a single-transaction alert, rewrite text + keyboard cleanly in place.
    const existingRows = ctx.callbackQuery.message?.reply_markup?.inline_keyboard ?? [];
    const isSingleAlert =
      existingRows.length === 1 &&
      existingRows[0]?.some((btn) => 'callback_data' in btn && btn.callback_data?.startsWith('tx_fix:'));

    if (isSingleAlert) {
      const kb = buildTransactionAlertKeyboard([updated]);
      await ctx
        .editMessageText(formatSingleTransactionAlert(updated), { reply_markup: kb })
        .catch(() => {});
    } else if (existingRows.length > 0) {
      // Multi-transaction batch notification: update the tapped button's label in place.
      const nextKb = new InlineKeyboard();
      existingRows.forEach((row, rIdx) => {
        row.forEach((btn) => {
          if ('callback_data' in btn && btn.callback_data) {
            if (btn.callback_data === `tx_excl:${prefix}`) {
              const shortMerchant = updated.merchant.slice(0, 18);
              const numMatch = btn.text.match(/#(\d+)/);
              const tag = numMatch ? `#${numMatch[1]}: ` : '';
              nextKb.text(
                nextExcluded ? `Count ${tag}${shortMerchant}` : `Ignore ${tag}${shortMerchant}`,
                btn.callback_data,
              );
            } else {
              nextKb.text(btn.text, btn.callback_data);
            }
          }
        });
        if (rIdx < existingRows.length - 1) nextKb.row();
      });
      await ctx.editMessageReplyMarkup({ reply_markup: nextKb }).catch(() => {});
    }
  });

  bot.callbackQuery(/^tx_fix:(.{1,32})$/, async (ctx) => {
    const prefix = ctx.match[1]!;
    const match = deps.store.findTransactionByPrefix(prefix);
    if (!match) {
      await ctx.answerCallbackQuery({ text: 'Transaction not found', show_alert: true });
      return;
    }
    const nextFixed = !match.isFixedOverride;
    deps.store.setTransactionFixedOverride(match.fingerprint, nextFixed);
    const updated = deps.store.getTransactionByFingerprint(match.fingerprint) ?? {
      ...match,
      isFixedOverride: nextFixed,
    };
    await ctx.answerCallbackQuery({
      text: nextFixed ? 'Marked as fixed bill' : 'Unmarked as fixed bill',
    });
    const kb = buildTransactionAlertKeyboard([updated]);
    await ctx
      .editMessageText(formatSingleTransactionAlert(updated), { reply_markup: kb })
      .catch(() => {});
  });

  bot.callbackQuery(/^set_(tz|time|sync):(.+)$/, async (ctx) => {
    const kind = ctx.match[1];
    const value = ctx.match[2] ?? '';

    try {
      if (kind === 'tz') {
        deps.summaryService.setActiveTimezone(value);
        deps.getScheduler()?.rescheduleDailySummary();
        await ctx.answerCallbackQuery({ text: `Timezone set to ${value}` });
      } else if (kind === 'time') {
        const updated = deps.summaryService.setDailySummaryTime(value);
        deps.getScheduler()?.rescheduleDailySummary();
        await ctx.answerCallbackQuery({ text: `Daily summary set to ${updated.normalized}` });
      } else if (kind === 'sync') {
        const mins = deps.summaryService.setAutoSyncIntervalMinutes(Number(value));
        deps.getScheduler()?.reschedulePeriodicSync();
        await ctx.answerCallbackQuery({ text: `Auto-sync set to every ${mins} min` });
      }

      const view = renderSettingsView();
      await ctx.editMessageText(view.text, { reply_markup: view.reply_markup }).catch(() => {});
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await ctx.answerCallbackQuery({ text: msg, show_alert: true });
    }
  });

  bot.callbackQuery(/^budget:(.+)$/, async (ctx) => {
    if (!deps.budgetService) {
      await ctx.answerCallbackQuery({ text: 'Budget unavailable', show_alert: true });
      return;
    }
    const action = ctx.match[1] ?? '';
    const cancelKb = new InlineKeyboard().text('Cancel', 'cancel_prompt');

    if (action === 'refresh') {
      pendingInput = null;
      await deps.ingestion.syncFromSheet().catch(() => null);
      const view = renderBudgetView();
      await ctx.answerCallbackQuery({ text: 'Updated' });
      await ctx.editMessageText(view.text, { reply_markup: view.reply_markup }).catch(() => {});
      return;
    }

    if (action === 'currency:CAD' || action === 'currency:USD') {
      const targetCcy: BudgetCurrency = action.endsWith('USD') ? 'USD' : 'CAD';
      const currentCcy = deps.budgetService.getConfig().currency;
      if (currentCcy === targetCcy) {
        await ctx.answerCallbackQuery({ text: `Already using ${targetCcy}` });
        return;
      }

      const today = formatDateInTimezone(new Date(), deps.summaryService.getActiveTimezone());
      const cacheKey = `${currentCcy}:${targetCcy}:${today}`;
      let rate: number | null = deps.store.getCachedFxRate(cacheKey)?.rate ?? null;
      if (rate === null && deps.fx) {
        try {
          const sample = await deps.fx.convertToUsdAndCad(1000, currentCcy, today, 'expense');
          rate =
            deps.store.getCachedFxRate(cacheKey)?.rate ??
            (targetCcy === 'USD' ? sample.amountUsd / 1000 : sample.amountCad / 1000);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          await ctx.answerCallbackQuery({
            text: `FX lookup failed; budget currency unchanged (${msg})`.slice(0, 190),
            show_alert: true,
          });
          return;
        }
      }

      if (rate === null || !Number.isFinite(rate) || rate <= 0) {
        await ctx.answerCallbackQuery({
          text: 'FX rate unavailable; budget currency unchanged.',
          show_alert: true,
        });
        return;
      }

      deps.budgetService.convertBudgetCurrency(targetCcy, rate);
      const view = renderBudgetView();
      await ctx.answerCallbackQuery({
        text: `Converted ${currentCcy} -> ${targetCcy} (rate ${rate.toFixed(4)})`,
      });
      await ctx.editMessageText(view.text, { reply_markup: view.reply_markup }).catch(() => {});
      return;
    }

    if (action === 'prompt_monthly') {
      const ccy = deps.budgetService.getConfig().currency;
      setPendingInput({ kind: 'monthly_budget' });
      await ctx.answerCallbackQuery();
      await ctx.reply(`Send your monthly budget amount (e.g. 1800 or 1800 ${ccy}):`, {
        reply_markup: cancelKb,
      });
      return;
    }

    if (action === 'prompt_total') {
      const ccy = deps.budgetService.getConfig().currency;
      setPendingInput({ kind: 'total_budget' });
      await ctx.answerCallbackQuery();
      await ctx.reply(`Send your total budget amount (e.g. 12000 or 12000 ${ccy}):`, {
        reply_markup: cancelKb,
      });
      return;
    }

    if (action === 'prompt_dates') {
      setPendingInput({ kind: 'budget_dates' });
      await ctx.answerCallbackQuery();
      await ctx.reply('Send your start and end dates in YYYY-MM-DD format (e.g. 2026-12-25 2027-06-30):', {
        reply_markup: cancelKb,
      });
      return;
    }

    if (action === 'fixed_menu') {
      pendingInput = null;
      const view = renderFixedBillsView();
      await ctx.answerCallbackQuery();
      await ctx.editMessageText(view.text, { reply_markup: view.reply_markup }).catch(() => {});
      return;
    }

    if (action.startsWith('fixed_preset:')) {
      const idx = Number(action.slice('fixed_preset:'.length));
      const billName = PRESET_FIXED_BILLS[idx];
      if (!billName) {
        await ctx.answerCallbackQuery({ text: 'Invalid preset', show_alert: true });
        return;
      }
      const ccy = deps.budgetService.getConfig().currency;
      setPendingInput({ kind: 'fixed_bill_amount', billName });
      await ctx.answerCallbackQuery();
      await ctx.reply(`Send the monthly ${ccy} amount for ${billName} (e.g. 900):`, {
        reply_markup: cancelKb,
      });
      return;
    }

    if (action === 'fixed_custom') {
      const ccy = deps.budgetService.getConfig().currency;
      setPendingInput({ kind: 'custom_fixed_bill' });
      await ctx.answerCallbackQuery();
      await ctx.reply(`Send the bill name and monthly ${ccy} amount (e.g. Gym 45):`, {
        reply_markup: cancelKb,
      });
      return;
    }

    if (action.startsWith('fixed_del:')) {
      const idx = Number(action.slice('fixed_del:'.length));
      const bills = deps.budgetService.getConfig().fixedBills;
      const target = bills[idx];
      if (target) {
        deps.budgetService.removeFixedBill(target.name);
        await ctx.answerCallbackQuery({ text: `Removed ${target.name}` });
      } else {
        await ctx.answerCallbackQuery({ text: 'Already removed' });
      }
      const view = renderFixedBillsView();
      await ctx.editMessageText(view.text, { reply_markup: view.reply_markup }).catch(() => {});
      return;
    }

    await ctx.answerCallbackQuery();
  });

  // Persistent quick-tap reply keyboard buttons
  bot.hears(MENU_BUTTONS.TODAY, handleToday);
  bot.hears(MENU_BUTTONS.BUDGET, handleBudget);
  bot.hears(MENU_BUTTONS.DASHBOARD, handleDashboard);
  bot.hears(MENU_BUTTONS.RECENT, handleRecent);
  bot.hears(MENU_BUTTONS.SYNC, handleSync);
  bot.hears(MENU_BUTTONS.STATUS, handleStatus);
  bot.hears(MENU_BUTTONS.SETTINGS, handleSettings);
  bot.hears(MENU_BUTTONS.LINK_TD, (ctx) => handleLinkPlaidBank(ctx, 'td'));
  bot.hears(MENU_BUTTONS.LINK_BMO, (ctx) => handleLinkPlaidBank(ctx, 'bmo'));
  bot.hears(MENU_BUTTONS.LINK_RBC, (ctx) => handleLinkPlaidBank(ctx, 'rbc'));
  bot.hears(MENU_BUTTONS.SHORTCUTS, handleShortcuts);
  bot.hears(MENU_BUTTONS.SET_SHEET, handlePromptSheet);
  bot.hears(MENU_BUTTONS.HELP, handleHelp);

  // Capture prompted user replies cleanly without typing slash commands
  bot.on('message:text', async (ctx) => {
    const { state: current, expired } = getActivePendingInput();
    if (expired) {
      await ctx.reply('That prompt expired after 10 minutes. Tap the button again to continue.', {
        reply_markup: mainMenu,
      });
      return;
    }
    if (!current) return;
    const text = ctx.message.text.trim();
    if (text.startsWith('/')) return;

    if (current.kind === 'sheet_url') {
      await handleConnectSheet(ctx, text);
      return;
    }

    if (!deps.budgetService) {
      pendingInput = null;
      return;
    }

    try {
      if (current.kind === 'monthly_budget') {
        const parsed = parseAmountAndOptionalCurrency(text);
        if (!parsed) {
          await ctx.reply('Could not parse amount. Send a number like 1800 or 1800 CAD.');
          return;
        }
        deps.budgetService.setMonthlyLimit(parsed.amount, parsed.currency);
        pendingInput = null;
        const view = renderBudgetView();
        await ctx.reply(view.text, { reply_markup: view.reply_markup });
        return;
      }

      if (current.kind === 'total_budget') {
        const parsed = parseAmountAndOptionalCurrency(text);
        if (!parsed) {
          await ctx.reply('Could not parse amount. Send a number like 12000 or 12000 CAD.');
          return;
        }
        deps.budgetService.setTotalLimit(parsed.amount, parsed.currency);
        pendingInput = null;
        const view = renderBudgetView();
        await ctx.reply(view.text, { reply_markup: view.reply_markup });
        return;
      }

      if (current.kind === 'budget_dates') {
        const parsed = parseDateRangeInput(text);
        if (!parsed) {
          await ctx.reply('Could not parse dates. Send two dates like: 2026-12-25 2027-06-30');
          return;
        }
        deps.budgetService.setDateRange(parsed.startDate, parsed.endDate);
        pendingInput = null;
        const view = renderBudgetView();
        await ctx.reply(view.text, { reply_markup: view.reply_markup });
        return;
      }

      if (current.kind === 'fixed_bill_amount') {
        const parsed = parseAmountAndOptionalCurrency(text);
        if (!parsed) {
          await ctx.reply(`Could not parse amount for ${current.billName}. Send a positive number like 900.`);
          return;
        }
        deps.budgetService.upsertFixedBill(current.billName, parsed.amount);
        pendingInput = null;
        const view = renderFixedBillsView();
        await ctx.reply(view.text, { reply_markup: view.reply_markup });
        return;
      }

      if (current.kind === 'custom_fixed_bill') {
        const parsed = parseCustomBillInput(text);
        if (!parsed) {
          await ctx.reply('Could not parse bill. Send a name and monthly amount like: Gym 45');
          return;
        }
        deps.budgetService.upsertFixedBill(parsed.name, parsed.amount);
        pendingInput = null;
        const view = renderFixedBillsView();
        await ctx.reply(view.text, { reply_markup: view.reply_markup });
        return;
      }
    } catch (err) {
      await ctx.reply(err instanceof Error ? err.message : String(err));
    }
  });

  // Statement drop handler (ABA PDF/CSV or TD CSV/PDF)
  bot.on('message:document', async (ctx) => {
    pendingInput = null;
    const doc = ctx.message.document;
    const filename = doc.file_name ?? 'statement.pdf';
    const caption = (ctx.message.caption ?? '').trim().toLowerCase();
    const bankHint: BankCode | undefined = deps.factory.has(caption) ? caption : undefined;

    await ctx.reply(`Parsing ${filename}...`, { reply_markup: mainMenu });
    try {
      const file = await ctx.getFile();
      const fileUrl = `https://api.telegram.org/file/bot${deps.botToken}/${file.file_path}`;
      const res = await fetch(fileUrl);
      if (!res.ok) {
        throw new Error(`Telegram file download failed (${res.status})`);
      }
      const buffer = Buffer.from(await res.arrayBuffer());

      const result = await deps.ingestion.ingestDocument({
        filename,
        buffer,
        bankHint,
      });

      const totalUsd = result.insertedTransactions.reduce((sum, tx) => sum + tx.amountUsd, 0);
      const totalCad = result.insertedTransactions.reduce((sum, tx) => sum + tx.amountCad, 0);

      const lines = [
        `Processed ${filename} with ${result.bank.toUpperCase()} strategy.`,
        `Parsed: ${result.parsedCount}`,
        `New logged: ${result.insertedCount}`,
        ...(result.queuedOutboxCount > 0
          ? [`Queued for Sheets retry: ${result.queuedOutboxCount}`]
          : []),
        `Reconciled with phone alerts: ${result.reconciledCount}`,
        `Duplicates skipped: ${result.skippedDuplicateCount}`,
        result.insertedCount > 0
          ? `New total: ${formatFiat(totalUsd, 'USD')} / ${formatFiat(totalCad, 'CAD')}`
          : 'No new rows added.',
      ];

      if (deps.budgetService && result.insertedCount > 0) {
        const alerts = deps.budgetService.checkThresholdAlerts();
        if (alerts.length > 0) {
          lines.push('', ...alerts);
        }
      }

      await ctx.reply(lines.join('\n'), { reply_markup: mainMenu });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await ctx.reply(`Could not import ${filename}: ${msg}`, { reply_markup: mainMenu });
    }
  });

  bot.catch((err) => {
    console.error('[telegram-bot] Unhandled error:', err.error);
  });

  return bot;
}
