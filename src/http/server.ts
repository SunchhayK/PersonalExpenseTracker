import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { URL } from 'node:url';
import {
  extractSignedLinkTokenInfo,
  verifyApiToken,
  verifySignedLinkToken,
  type SignedLinkTokenInfo,
} from '../auth/guard.js';
import type { BankStrategyFactory } from '../banks/factory.js';
import type { TdPlaidGateway } from '../banks/td/plaidClient.js';
import { formatSingleTransactionAlert } from '../bot/telegramBot.js';
import { BudgetService } from '../budget/budgetService.js';
import type { TrackerStore } from '../db/store.js';
import { UnsupportedCurrencyError } from '../fx/converter.js';
import {
  ConfigurationError,
  SETTING_SHEET_ID,
  SETTING_SHEET_TITLE,
  type IngestionService,
} from '../pipeline/ingestionService.js';
import {
  formatCurrencyAmount,
  formatDateInTimezone,
  formatFiat,
  isValidCalendarDate,
  SummaryService,
} from '../summary/summaryService.js';
import { isBankCode, type BankCode, type EnrichedTransaction } from '../types/transaction.js';
import { DASHBOARD_PAGE_CSP, renderDashboardHtml } from './dashboardPage.js';
import { renderShortcutsSetupHtml, SHORTCUTS_PAGE_CSP } from './shortcutsPage.js';

export type NotifyUserFn = (
  text: string,
  options?: { transactions?: EnrichedTransaction[] },
) => Promise<void>;

export interface RateLimitConfig {
  webhookPerMinute: number;
  plaidPerMinute: number;
  dashboardPerMinute?: number;
}

export interface HttpServerDeps {
  apiAuthToken: string;
  allowedTelegramUserId: number;
  publicBaseUrl?: string;
  factory: BankStrategyFactory;
  ingestion: IngestionService;
  store: TrackerStore;
  plaid: TdPlaidGateway;
  summaryService?: SummaryService;
  budgetService?: BudgetService;
  notifyUser?: NotifyUserFn;
  rateLimit?: RateLimitConfig | false;
}

export const MAX_BODY_BYTES = 256 * 1024;
export const MAX_BATCH_EVENTS = 200;
const DEFAULT_RATE_LIMIT: RateLimitConfig = {
  webhookPerMinute: 60,
  plaidPerMinute: 15,
  dashboardPerMinute: 120,
};
const RATE_LIMIT_WINDOW_MS = 60_000;
const PLAID_LINK_CSP =
  "default-src 'none'; script-src 'unsafe-inline' https://cdn.plaid.com; style-src 'unsafe-inline'; connect-src 'self' https://*.plaid.com; frame-src https://cdn.plaid.com https://*.plaid.com; img-src https://cdn.plaid.com data:";

class SlidingWindowRateLimiter {
  private readonly hits = new Map<string, number[]>();

  check(key: string, maxPerMinute: number): { allowed: boolean; retryAfterSeconds: number } {
    if (maxPerMinute <= 0) {
      return { allowed: true, retryAfterSeconds: 0 };
    }
    const now = Date.now();
    const cutoff = now - RATE_LIMIT_WINDOW_MS;

    if (this.hits.size > 1000) {
      for (const [entryKey, timestamps] of this.hits) {
        const recent = timestamps.filter((ts) => ts > cutoff);
        if (recent.length === 0) {
          this.hits.delete(entryKey);
        } else {
          this.hits.set(entryKey, recent);
        }
      }
    }

    const recent = (this.hits.get(key) ?? []).filter((ts) => ts > cutoff);
    if (recent.length >= maxPerMinute) {
      this.hits.set(key, recent);
      const retryAfterSeconds = Math.max(1, Math.ceil((recent[0]! + RATE_LIMIT_WINDOW_MS - now) / 1000));
      return { allowed: false, retryAfterSeconds };
    }

    recent.push(now);
    this.hits.set(key, recent);
    return { allowed: true, retryAfterSeconds: 0 };
  }
}

const DANGEROUS_JSON_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const contentLengthHeader = req.headers['content-length'];
  if (typeof contentLengthHeader === 'string') {
    const declaredLength = Number(contentLengthHeader);
    if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
      req.resume();
      throw new HttpError(413, 'Request payload too large', { Connection: 'close' });
    }
  }

  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      req.resume();
      throw new HttpError(413, 'Request payload too large', { Connection: 'close' });
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw, (key, value: unknown) =>
      DANGEROUS_JSON_KEYS.has(key) ? undefined : value,
    );
  } catch {
    throw new HttpError(400, 'Malformed JSON body');
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new HttpError(400, 'Expected JSON object body');
  }
  return parsed as Record<string, unknown>;
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  const json = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(json),
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(json);
}

function sendMethodNotAllowed(res: ServerResponse, allowedMethod: string): void {
  sendJson(res, 405, { error: 'Method not allowed' }, { Allow: allowedMethod });
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeJsonForScript(value: string): string {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

function resolvePlaidLinkToken(
  token: string | null | undefined,
  secret: string,
  factory: BankStrategyFactory,
): { bank: BankCode; displayName: string; tokenInfo: SignedLinkTokenInfo } | null {
  for (const strategy of factory.listAll()) {
    if (!strategy.supportsScheduledPull) continue;
    const tokenInfo = extractSignedLinkTokenInfo(
      token,
      secret,
      `plaid-link-${strategy.bankCode}`,
    );
    if (tokenInfo) {
      return {
        bank: strategy.bankCode,
        displayName: strategy.displayName,
        tokenInfo,
      };
    }
  }
  return null;
}

function renderPlaidLinkHtml(
  linkToken: string,
  authToken: string,
  bankDisplayName = 'TD Canada Trust',
  isUpdateMode = false,
): string {
  const safeLinkToken = safeJsonForScript(linkToken);
  const safeAuthToken = safeJsonForScript(authToken);
  const safeBankName = escapeHtml(bankDisplayName);
  const actionLabel = isUpdateMode ? `Reconnect ${safeBankName}` : `Connect ${safeBankName}`;
  const introText = isUpdateMode
    ? `This one-time update link re-authenticates your existing ${safeBankName} connection without using a new Plaid Trial slot.`
    : `This one-time link connects your ${safeBankName} account to your personal homeserver expense tracker.`;
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Link ${safeBankName} Account</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, sans-serif; max-width: 480px; margin: 48px auto; padding: 0 20px; color: #111; }
    button { background: #008a00; color: #fff; border: 0; padding: 12px 20px; font-size: 16px; border-radius: 6px; cursor: pointer; }
    #status { margin-top: 16px; font-size: 14px; color: #333; }
  </style>
  <script src="https://cdn.plaid.com/link/v2/stable/link-initialize.js"></script>
</head>
<body>
  <h2>${actionLabel} via Plaid</h2>
  <p>${introText}</p>
  <button id="link-btn">${actionLabel}</button>
  <p id="status"></p>
  <script>
    const statusEl = document.getElementById('status');
    const linkToken = ${safeLinkToken};
    const authToken = ${safeAuthToken};
    const isUpdateMode = ${isUpdateMode ? 'true' : 'false'};
    const bankName = ${safeJsonForScript(bankDisplayName)};
    async function finishExchange(publicToken) {
      statusEl.textContent = isUpdateMode ? 'Verifying re-authenticated connection...' : 'Saving connection...';
      const payload = isUpdateMode
        ? { updateMode: true, token: authToken }
        : { publicToken: publicToken, token: authToken };
      const res = await fetch('/api/plaid/exchange', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      if (res.ok) {
        statusEl.textContent = (isUpdateMode ? 'Reconnected to ' : 'Connected to ') + data.institutionName + '. You can close this tab and return to Telegram.';
      } else {
        statusEl.textContent = 'Error: ' + (data.error || 'Failed to save connection');
      }
    }
    const handler = Plaid.create({
      token: linkToken,
      onSuccess: finishExchange,
      onExit: function(err) {
        if (err) {
          statusEl.textContent = 'Plaid Link exited: ' + (err.display_message || err.error_message || 'Cancelled');
        }
      }
    });
    document.getElementById('link-btn').addEventListener('click', () => {
      try {
        sessionStorage.setItem('plaid_oauth_ctx', JSON.stringify({ linkToken, authToken, isUpdateMode, bankName }));
      } catch {}
      handler.open();
    });
  </script>
</body>
</html>`;
}

function renderPlaidOAuthReturnHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Completing Plaid OAuth</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, sans-serif; max-width: 480px; margin: 48px auto; padding: 0 20px; color: #111; }
    #status { margin-top: 16px; font-size: 14px; color: #333; }
  </style>
  <script src="https://cdn.plaid.com/link/v2/stable/link-initialize.js"></script>
</head>
<body>
  <h2>Completing Bank Authorization</h2>
  <p id="status">Resuming Plaid Link...</p>
  <script>
    const statusEl = document.getElementById('status');
    let saved = null;
    try {
      const raw = sessionStorage.getItem('plaid_oauth_ctx');
      if (raw) saved = JSON.parse(raw);
    } catch {}
    if (!saved || !saved.linkToken || !saved.authToken) {
      statusEl.textContent = 'Missing Plaid OAuth session. Please reopen your link from Telegram in the same browser tab.';
    } else {
      const handler = Plaid.create({
        token: saved.linkToken,
        receivedRedirectUri: window.location.href,
        onSuccess: async function(public_token) {
          statusEl.textContent = saved.isUpdateMode ? 'Verifying re-authenticated connection...' : 'Saving connection...';
          const payload = saved.isUpdateMode
            ? { updateMode: true, token: saved.authToken }
            : { publicToken: public_token, token: saved.authToken };
          const res = await fetch('/api/plaid/exchange', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
          });
          const data = await res.json();
          try { sessionStorage.removeItem('plaid_oauth_ctx'); } catch {}
          if (res.ok) {
            statusEl.textContent = (saved.isUpdateMode ? 'Reconnected to ' : 'Connected to ') + data.institutionName + '. You can close this tab and return to Telegram.';
          } else {
            statusEl.textContent = 'Error: ' + (data.error || 'Failed to save connection');
          }
        },
        onExit: function(err) {
          if (err) {
            statusEl.textContent = 'Plaid Link exited: ' + (err.display_message || err.error_message || 'Cancelled');
          }
        }
      });
      handler.open();
    }
  </script>
</body>
</html>`;
}

interface BatchEventResult {
  index: number;
  ok: boolean;
  bank?: string;
  source?: string;
  parsedCount?: number;
  insertedCount?: number;
  skippedDuplicateCount?: number;
  reconciledCount?: number;
  queuedOutboxCount?: number;
  error?: string;
}

export function createAppHttpServer(deps: HttpServerDeps): http.Server {
  const rateLimitConfig = deps.rateLimit === undefined ? DEFAULT_RATE_LIMIT : deps.rateLimit;
  const rateLimiter = rateLimitConfig ? new SlidingWindowRateLimiter() : null;

  const enforceRateLimit = (
    req: IncomingMessage,
    res: ServerResponse,
    bucket: 'webhook' | 'plaid' | 'dashboard',
  ): boolean => {
    if (!rateLimiter || !rateLimitConfig) return true;
    const limit =
      bucket === 'webhook'
        ? rateLimitConfig.webhookPerMinute
        : bucket === 'dashboard'
          ? (rateLimitConfig.dashboardPerMinute ?? 120)
          : rateLimitConfig.plaidPerMinute;
    const ip = req.socket.remoteAddress ?? 'unknown';
    const check = rateLimiter.check(`${bucket}:${ip}`, limit);
    if (!check.allowed) {
      sendJson(
        res,
        429,
        { error: 'Too many requests' },
        { 'Retry-After': String(check.retryAfterSeconds) },
      );
      return false;
    }
    return true;
  };

  const verifyDashboardAuth = (req: IncomingMessage): boolean => {
    if (verifyApiToken(req.headers, deps.apiAuthToken)) return true;
    const dashHeader = Array.isArray(req.headers['x-dashboard-token'])
      ? req.headers['x-dashboard-token'][0]
      : req.headers['x-dashboard-token'];
    if (dashHeader && verifySignedLinkToken(dashHeader.trim(), deps.apiAuthToken, 'dashboard')) {
      return true;
    }
    return false;
  };

  const resolveSummaryService = (): SummaryService =>
    deps.summaryService ?? new SummaryService(deps.store);

  const resolveBudgetService = (): BudgetService =>
    deps.budgetService ?? new BudgetService(deps.store, resolveSummaryService());

  const server = http.createServer(async (req, res) => {
    try {
      let url: URL;
      try {
        url = new URL(req.url ?? '/', 'http://localhost');
      } catch {
        throw new HttpError(400, 'Invalid request URL');
      }

      if (url.pathname === '/health') {
        if (req.method !== 'GET') {
          sendMethodNotAllowed(res, 'GET');
          return;
        }
        let dbOk = false;
        let unsyncedOutboxCount: number | null = null;
        const isAuthenticated = verifyApiToken(req.headers, deps.apiAuthToken);
        try {
          dbOk = deps.store.ping();
          if (dbOk && isAuthenticated) {
            unsyncedOutboxCount = deps.store.getUnsyncedCount();
          }
        } catch {
          dbOk = false;
          unsyncedOutboxCount = null;
        }
        if (!isAuthenticated) {
          sendJson(res, dbOk ? 200 : 503, {
            status: dbOk ? 'ok' : 'degraded',
          });
          return;
        }
        const banks = deps.factory.listAll().map((strategy) => strategy.bankCode);
        sendJson(res, dbOk ? 200 : 503, {
          status: dbOk ? 'ok' : 'degraded',
          db: dbOk ? 'ok' : 'error',
          banks,
          unsyncedOutboxCount,
        });
        return;
      }

      // Batch webhook endpoint for flushing queued offline iOS 27 Shortcut notifications
      if (url.pathname === '/api/webhooks/batch') {
        if (req.method !== 'POST') {
          sendMethodNotAllowed(res, 'POST');
          return;
        }
        if (!enforceRateLimit(req, res, 'webhook')) {
          return;
        }
        if (!verifyApiToken(req.headers, deps.apiAuthToken)) {
          sendJson(res, 401, { error: 'Unauthorized' });
          return;
        }

        const body = await readJsonBody(req);
        const rawEvents = body.events;
        if (!Array.isArray(rawEvents)) {
          sendJson(res, 400, { error: 'Expected { events: [...] }' });
          return;
        }
        if (rawEvents.length > MAX_BATCH_EVENTS) {
          sendJson(res, 400, {
            error: `Batch size exceeds maximum of ${MAX_BATCH_EVENTS} events`,
          });
          return;
        }

        let totalParsed = 0;
        let totalInserted = 0;
        let totalSkipped = 0;
        let totalReconciled = 0;
        let succeededEvents = 0;
        let failedEvents = 0;
        const insertedEntries: Array<{ text: string; fingerprints: string[]; tx: EnrichedTransaction }> = [];
        const results: BatchEventResult[] = [];
        const resultFingerprints: string[][] = [];

        for (let i = 0; i < rawEvents.length; i += 1) {
          const item = rawEvents[i];
          if (typeof item !== 'object' || item === null || Array.isArray(item)) {
            failedEvents += 1;
            results.push({ index: i, ok: false, error: 'Event must be a JSON object' });
            resultFingerprints.push([]);
            continue;
          }

          const record = item as Record<string, unknown>;
          const bankRaw = typeof record.bank === 'string' ? record.bank.trim().toLowerCase() : '';
          if (!bankRaw) {
            failedEvents += 1;
            results.push({ index: i, ok: false, error: 'Missing or invalid bank field' });
            resultFingerprints.push([]);
            continue;
          }
          if (!deps.factory.has(bankRaw)) {
            failedEvents += 1;
            results.push({ index: i, ok: false, bank: bankRaw, error: 'Unknown bank strategy' });
            resultFingerprints.push([]);
            continue;
          }

          try {
            const summary = await deps.ingestion.ingestWebhook(bankRaw, record, {
              deferOutboxFlush: true,
            });
            succeededEvents += 1;
            totalParsed += summary.parsedCount;
            totalInserted += summary.insertedCount;
            totalSkipped += summary.skippedDuplicateCount;
            totalReconciled += summary.reconciledCount;
            const fps = summary.insertedTransactions.map((tx) => tx.fingerprint);
            results.push({
              index: i,
              ok: true,
              bank: summary.bank,
              source: summary.source,
              parsedCount: summary.parsedCount,
              insertedCount: summary.insertedCount,
              skippedDuplicateCount: summary.skippedDuplicateCount,
              reconciledCount: summary.reconciledCount,
              queuedOutboxCount: summary.queuedOutboxCount,
            });
            resultFingerprints.push(fps);
            for (const tx of summary.insertedTransactions) {
              const sign = tx.direction === 'refund' ? '-' : '';
              insertedEntries.push({
                text: `Logged [${tx.bank.toUpperCase()}] ${tx.merchant}: ${sign}${formatCurrencyAmount(Math.abs(tx.originalAmount), tx.originalCurrency)} (${formatFiat(tx.amountUsd, 'USD')} / ${formatFiat(tx.amountCad, 'CAD')})`,
                fingerprints: [tx.fingerprint],
                tx,
              });
            }
          } catch (eventErr) {
            failedEvents += 1;
            const error =
              eventErr instanceof ConfigurationError || eventErr instanceof UnsupportedCurrencyError
                ? eventErr.message
                : 'Event ingestion failed';
            results.push({ index: i, ok: false, bank: bankRaw, error });
            resultFingerprints.push([]);
          }
        }

        // Flush all newly queued batch transactions in one serialized Sheets append call
        const flush =
          succeededEvents > 0 && deps.ingestion.getActiveSheetId()
            ? await deps.ingestion.flushOutbox()
            : null;
        let totalQueuedOutbox = 0;
        for (let i = 0; i < results.length; i += 1) {
          const entry = results[i]!;
          if (!entry.ok) continue;
          const fps = resultFingerprints[i]!;
          const queued =
            fps.length === 0 || (flush && !flush.error && flush.remainingCount === 0)
              ? 0
              : deps.store.countUnsyncedByFingerprints(fps);
          entry.queuedOutboxCount = queued;
          totalQueuedOutbox += queued;
        }

        if (insertedEntries.length > 0 && deps.notifyUser) {
          const budgetAlerts = deps.budgetService ? deps.budgetService.checkThresholdAlerts() : [];
          if (insertedEntries.length === 1) {
            const single = insertedEntries[0]!;
            const isQueued =
              Boolean(flush?.error) && deps.store.countUnsyncedByFingerprints(single.fingerprints) > 0;
            const text = formatSingleTransactionAlert(single.tx, {
              queued: isQueued,
              budgetAlerts,
            });
            await deps.notifyUser(text, { transactions: [single.tx] }).catch(() => {});
          } else {
            const insertedLines = insertedEntries.map((item, idx) => {
              const isQueued =
                Boolean(flush?.error) && deps.store.countUnsyncedByFingerprints(item.fingerprints) > 0;
              return `${idx + 1}. ${item.text}${isQueued ? ' [queued]' : ''}`;
            });
            if (budgetAlerts.length > 0) {
              insertedLines.push('', ...budgetAlerts);
            }
            await deps
              .notifyUser(insertedLines.join('\n'), {
                transactions: insertedEntries.map((item) => item.tx),
              })
              .catch(() => {});
          }
        }

        sendJson(res, 200, {
          ok: failedEvents === 0,
          processedEvents: rawEvents.length,
          succeededEvents,
          failedEvents,
          parsedCount: totalParsed,
          insertedCount: totalInserted,
          skippedDuplicateCount: totalSkipped,
          reconciledCount: totalReconciled,
          queuedOutboxCount: totalQueuedOutbox,
          results,
        });
        return;
      }

      // Real-time webhook endpoint for Apple Pay Shortcuts or phone push alert forwarders
      const webhookMatch = url.pathname.match(/^\/api\/webhooks\/([a-z0-9_-]+)$/i);
      if (webhookMatch) {
        if (req.method !== 'POST') {
          sendMethodNotAllowed(res, 'POST');
          return;
        }
        if (!enforceRateLimit(req, res, 'webhook')) {
          return;
        }
        if (!verifyApiToken(req.headers, deps.apiAuthToken)) {
          sendJson(res, 401, { error: 'Unauthorized' });
          return;
        }

        const bankParam = webhookMatch[1]!.toLowerCase();
        if (!deps.factory.has(bankParam)) {
          sendJson(res, 404, { error: `Unknown bank strategy: ${bankParam}` });
          return;
        }

        const body = await readJsonBody(req);
        const summary = await deps.ingestion.ingestWebhook(bankParam, body);

        if (summary.insertedTransactions.length > 0 && deps.notifyUser) {
          const budgetAlerts = deps.budgetService ? deps.budgetService.checkThresholdAlerts() : [];
          if (summary.insertedTransactions.length === 1) {
            const text = formatSingleTransactionAlert(summary.insertedTransactions[0]!, {
              queued: summary.queuedOutboxCount > 0,
              budgetAlerts,
            });
            await deps
              .notifyUser(text, { transactions: summary.insertedTransactions })
              .catch(() => {});
          } else {
            const queuedNote = summary.queuedOutboxCount > 0 ? ' [queued]' : '';
            const lines = summary.insertedTransactions.map((tx, idx) => {
              const sign = tx.direction === 'refund' ? '-' : '';
              return `${idx + 1}. Logged [${tx.bank.toUpperCase()}] ${tx.merchant}: ${sign}${formatCurrencyAmount(Math.abs(tx.originalAmount), tx.originalCurrency)} (${formatFiat(tx.amountUsd, 'USD')} / ${formatFiat(tx.amountCad, 'CAD')})${queuedNote}`;
            });
            if (budgetAlerts.length > 0) {
              lines.push('', ...budgetAlerts);
            }
            await deps
              .notifyUser(lines.join('\n'), { transactions: summary.insertedTransactions })
              .catch(() => {});
          }
        }

        sendJson(res, 200, {
          ok: true,
          bank: summary.bank,
          source: summary.source,
          parsedCount: summary.parsedCount,
          insertedCount: summary.insertedCount,
          skippedDuplicateCount: summary.skippedDuplicateCount,
          reconciledCount: summary.reconciledCount,
          queuedOutboxCount: summary.queuedOutboxCount,
        });
        return;
      }

      // Live interactive Expense & Budget Dashboard webpage
      if (url.pathname === '/' || url.pathname === '/dashboard') {
        if (req.method !== 'GET') {
          sendMethodNotAllowed(res, 'GET');
          return;
        }
        if (!enforceRateLimit(req, res, 'dashboard')) {
          return;
        }
        const queryToken = url.searchParams.get('token');
        const hasValidSigned = Boolean(
          queryToken && verifySignedLinkToken(queryToken, deps.apiAuthToken, 'dashboard'),
        );
        const html = renderDashboardHtml({
          initialSignedToken: hasValidSigned ? queryToken : null,
          tokenInvalid: Boolean(queryToken && !hasValidSigned),
        });
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
          'Content-Security-Policy': DASHBOARD_PAGE_CSP,
          'Referrer-Policy': 'no-referrer',
        });
        res.end(html);
        return;
      }

      // Dashboard REST API (authenticated via Bearer API token or signed Telegram dashboard token)
      if (url.pathname === '/api/dashboard/state') {
        if (req.method !== 'GET') {
          sendMethodNotAllowed(res, 'GET');
          return;
        }
        if (!enforceRateLimit(req, res, 'dashboard')) {
          return;
        }
        if (!verifyDashboardAuth(req)) {
          sendJson(res, 401, { error: 'Unauthorized' });
          return;
        }

        const summarySvc = resolveSummaryService();
        const budgetSvc = resolveBudgetService();
        const timezone = summarySvc.getActiveTimezone();
        const asOfDate = formatDateInTimezone(new Date(), timezone);
        const transactions = deps.store.getAllTransactions();
        const config = budgetSvc.getConfig();
        const forecast = budgetSvc.getForecast(asOfDate);
        const categoryTargets = budgetSvc.getCategoryTargets();

        sendJson(res, 200, {
          asOfDate,
          timezone,
          sheetId: deps.store.getSetting(SETTING_SHEET_ID),
          sheetTitle: deps.store.getSetting(SETTING_SHEET_TITLE),
          unsyncedOutboxCount: deps.store.getUnsyncedCount(),
          budget: {
            config,
            forecast,
            categoryTargets,
          },
          transactions,
        });
        return;
      }

      if (url.pathname === '/api/dashboard/transactions') {
        if (req.method !== 'POST') {
          sendMethodNotAllowed(res, 'POST');
          return;
        }
        if (!enforceRateLimit(req, res, 'dashboard')) {
          return;
        }
        if (!verifyDashboardAuth(req)) {
          sendJson(res, 401, { error: 'Unauthorized' });
          return;
        }

        const body = await readJsonBody(req);
        const date = typeof body.date === 'string' ? body.date.trim() : '';
        const bankRaw = typeof body.bank === 'string' ? body.bank.trim().toLowerCase() : 'td';
        const bank: BankCode = isBankCode(bankRaw) ? bankRaw : 'td';
        const merchant = typeof body.merchant === 'string' ? body.merchant : '';
        const category = typeof body.category === 'string' ? body.category : undefined;
        const originalAmount = Number(body.originalAmount);
        const originalCurrency =
          typeof body.originalCurrency === 'string' ? body.originalCurrency.trim().toUpperCase() : 'CAD';
        const direction = body.direction === 'refund' ? 'refund' : 'expense';
        const cardLabel = typeof body.cardLabel === 'string' ? body.cardLabel : undefined;
        const notes = typeof body.notes === 'string' ? body.notes : undefined;

        if (!isValidCalendarDate(date)) {
          sendJson(res, 400, { error: 'Valid YYYY-MM-DD date is required.' });
          return;
        }
        if (!Number.isFinite(originalAmount) || originalAmount <= 0) {
          sendJson(res, 400, { error: 'originalAmount must be a positive number.' });
          return;
        }

        const result = await deps.ingestion.addManualTransaction({
          date,
          bank,
          cardLabel,
          merchant,
          category,
          originalAmount,
          originalCurrency,
          direction,
          notes,
        });

        sendJson(res, result.status === 'inserted' ? 201 : 200, {
          ok: true,
          status: result.status,
          transaction: result.transaction,
          ...(result.outboxError ? { outboxError: result.outboxError } : {}),
        });
        return;
      }

      const dashTxMatch = url.pathname.match(/^\/api\/dashboard\/transactions\/([a-f0-9]{12,64})$/i);
      if (dashTxMatch) {
        const fingerprint = dashTxMatch[1]!;
        if (!enforceRateLimit(req, res, 'dashboard')) {
          return;
        }
        if (!verifyDashboardAuth(req)) {
          sendJson(res, 401, { error: 'Unauthorized' });
          return;
        }

        if (req.method === 'PATCH') {
          const existing = deps.store.getTransactionByFingerprint(fingerprint);
          if (!existing) {
            sendJson(res, 404, { error: 'Transaction not found' });
            return;
          }
          const body = await readJsonBody(req);
          const patch: {
            date?: string;
            merchant?: string;
            category?: string;
            notes?: string | null;
            isFixedOverride?: boolean;
            isExcluded?: boolean;
          } = {};

          if (typeof body.date === 'string') {
            if (!isValidCalendarDate(body.date.trim())) {
              sendJson(res, 400, { error: 'Invalid YYYY-MM-DD date.' });
              return;
            }
            patch.date = body.date.trim();
          }
          if (typeof body.merchant === 'string') {
            const cleaned = body.merchant.trim().slice(0, 120);
            if (!cleaned) {
              sendJson(res, 400, { error: 'Merchant cannot be empty.' });
              return;
            }
            patch.merchant = cleaned;
          }
          if (typeof body.category === 'string') {
            const cleaned = body.category.trim().slice(0, 60);
            if (!cleaned) {
              sendJson(res, 400, { error: 'Category cannot be empty.' });
              return;
            }
            patch.category = cleaned;
          }
          if (body.notes === null) {
            patch.notes = null;
          } else if (typeof body.notes === 'string') {
            patch.notes = body.notes.trim().slice(0, 500) || null;
          }
          if (typeof body.isFixedOverride === 'boolean') {
            patch.isFixedOverride = body.isFixedOverride;
          }
          if (typeof body.isExcluded === 'boolean') {
            patch.isExcluded = body.isExcluded;
          }

          if (patch.isExcluded !== undefined) {
            deps.store.setTransactionExcluded(fingerprint, patch.isExcluded);
          }
          const updated = deps.store.updateTransaction(fingerprint, patch);
          const needsSheetSync =
            patch.isExcluded !== undefined ||
            patch.date !== undefined ||
            patch.merchant !== undefined ||
            patch.category !== undefined ||
            patch.notes !== undefined;
          const sheetSync = needsSheetSync ? await deps.ingestion.syncAllToSheet() : null;

          sendJson(res, 200, {
            ok: true,
            transaction: updated,
            ...(sheetSync ? { sheetSync } : {}),
          });
          return;
        }

        if (req.method === 'DELETE') {
          const deleted = deps.store.deleteTransaction(fingerprint);
          if (!deleted) {
            sendJson(res, 404, { error: 'Transaction not found' });
            return;
          }
          const sheetSync = await deps.ingestion.syncAllToSheet();
          sendJson(res, 200, { ok: true, deleted: true, sheetSync });
          return;
        }

        sendMethodNotAllowed(res, 'PATCH, DELETE');
        return;
      }

      if (url.pathname === '/api/dashboard/budget') {
        if (req.method !== 'PUT') {
          sendMethodNotAllowed(res, 'PUT');
          return;
        }
        if (!enforceRateLimit(req, res, 'dashboard')) {
          return;
        }
        if (!verifyDashboardAuth(req)) {
          sendJson(res, 401, { error: 'Unauthorized' });
          return;
        }

        const body = await readJsonBody(req);
        const budgetSvc = resolveBudgetService();
        try {
          const config = budgetSvc.replaceConfig({
            currency:
              body.currency === 'CAD' || body.currency === 'USD' ? body.currency : undefined,
            monthlyLimit:
              body.monthlyLimit === null
                ? null
                : typeof body.monthlyLimit === 'number'
                  ? body.monthlyLimit
                  : undefined,
            totalLimit:
              body.totalLimit === null
                ? null
                : typeof body.totalLimit === 'number'
                  ? body.totalLimit
                  : undefined,
            startDate:
              body.startDate === null
                ? null
                : typeof body.startDate === 'string'
                  ? body.startDate
                  : undefined,
            endDate:
              body.endDate === null
                ? null
                : typeof body.endDate === 'string'
                  ? body.endDate
                  : undefined,
            fixedBills: Array.isArray(body.fixedBills)
              ? (body.fixedBills as Array<{ name: string; amount: number }>)
              : undefined,
          });
          const categoryTargets =
            body.categoryTargets &&
            typeof body.categoryTargets === 'object' &&
            !Array.isArray(body.categoryTargets)
              ? budgetSvc.setCategoryTargets(body.categoryTargets as Record<string, number>)
              : budgetSvc.getCategoryTargets();

          sendJson(res, 200, {
            ok: true,
            config,
            categoryTargets,
            forecast: budgetSvc.getForecast(),
          });
        } catch (err) {
          sendJson(res, 400, { error: err instanceof Error ? err.message : 'Invalid budget input' });
        }
        return;
      }

      if (url.pathname === '/api/dashboard/sync') {
        if (req.method !== 'POST') {
          sendMethodNotAllowed(res, 'POST');
          return;
        }
        if (!enforceRateLimit(req, res, 'dashboard')) {
          return;
        }
        if (!verifyDashboardAuth(req)) {
          sendJson(res, 401, { error: 'Unauthorized' });
          return;
        }
        const outbox = await deps.ingestion.flushOutbox();
        const mirror = await deps.ingestion.syncFromSheet();
        sendJson(res, 200, { ok: true, outbox, mirror });
        return;
      }

      // Private signed iPhone Shortcuts 1-tap copy setup page
      if (url.pathname === '/shortcuts') {
        if (req.method !== 'GET') {
          sendMethodNotAllowed(res, 'GET');
          return;
        }
        if (!enforceRateLimit(req, res, 'plaid')) {
          return;
        }
        const token = url.searchParams.get('token');
        if (!verifySignedLinkToken(token, deps.apiAuthToken, 'shortcuts-setup')) {
          sendJson(res, 401, {
            error: 'Invalid or expired link token. Run /shortcuts in Telegram for a fresh link.',
          });
          return;
        }

        const html = renderShortcutsSetupHtml(
          deps.publicBaseUrl ?? 'https://expenses.labyrinth.buzz',
        );
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
          'Content-Security-Policy': SHORTCUTS_PAGE_CSP,
          'Referrer-Policy': 'no-referrer',
        });
        res.end(html);
        return;
      }

      // One-time signed browser page to link a Plaid-enabled bank (TD, BMO, RBC)
      if (url.pathname === '/plaid/link') {
        if (req.method !== 'GET') {
          sendMethodNotAllowed(res, 'GET');
          return;
        }
        if (!enforceRateLimit(req, res, 'plaid')) {
          return;
        }
        const token = url.searchParams.get('token');
        const resolved = resolvePlaidLinkToken(token, deps.apiAuthToken, deps.factory);
        if (!resolved) {
          sendJson(res, 401, {
            error:
              'Invalid or expired link token. Run /link_td, /link_bmo, or /link_rbc in Telegram for a fresh link.',
          });
          return;
        }

        const existingConnection = deps.store.getPlaidConnection(resolved.bank);
        const isUpdateMode = existingConnection !== null;
        const linkToken = await deps.plaid.createLinkToken(
          String(deps.allowedTelegramUserId),
          isUpdateMode ? { accessToken: existingConnection.accessToken } : undefined,
        );
        const html = renderPlaidLinkHtml(linkToken, token!, resolved.displayName, isUpdateMode);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
          'Content-Security-Policy': PLAID_LINK_CSP,
          'Referrer-Policy': 'no-referrer',
        });
        res.end(html);
        return;
      }

      // OAuth return page for Plaid institutions (allowlist <PUBLIC_BASE_URL>/plaid/oauth in Plaid Dashboard)
      if (url.pathname === '/plaid/oauth') {
        if (req.method !== 'GET') {
          sendMethodNotAllowed(res, 'GET');
          return;
        }
        if (!enforceRateLimit(req, res, 'plaid')) {
          return;
        }
        const html = renderPlaidOAuthReturnHtml();
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
          'Content-Security-Policy': PLAID_LINK_CSP,
          'Referrer-Policy': 'no-referrer',
        });
        res.end(html);
        return;
      }

      if (url.pathname === '/api/plaid/exchange') {
        if (req.method !== 'POST') {
          sendMethodNotAllowed(res, 'POST');
          return;
        }
        if (!enforceRateLimit(req, res, 'plaid')) {
          return;
        }
        const body = await readJsonBody(req);
        const token = typeof body.token === 'string' ? body.token : null;
        const publicToken = typeof body.publicToken === 'string' ? body.publicToken.trim() : null;
        const isUpdateMode = body.updateMode === true;

        const resolved = resolvePlaidLinkToken(token, deps.apiAuthToken, deps.factory);
        if (!resolved) {
          sendJson(res, 401, { error: 'Invalid or expired link token' });
          return;
        }
        if (!isUpdateMode && !publicToken) {
          sendJson(res, 400, { error: 'publicToken is required' });
          return;
        }
        if (!deps.store.consumeLinkNonce(resolved.tokenInfo.nonce, resolved.tokenInfo.expiresAt)) {
          sendJson(res, 401, { error: 'Link token has already been used' });
          return;
        }

        let institutionName = resolved.displayName;
        if (isUpdateMode) {
          const existing = deps.store.getPlaidConnection(resolved.bank);
          if (!existing) {
            sendJson(res, 400, { error: 'No existing Plaid connection found to update' });
            return;
          }
          institutionName = existing.institutionName;
        } else {
          const exchanged = await deps.plaid.exchangePublicToken(publicToken!, resolved.displayName);
          institutionName = exchanged.institutionName;
          deps.store.savePlaidConnection({
            bank: resolved.bank,
            itemId: exchanged.itemId,
            accessToken: exchanged.accessToken,
            cursor: null,
            institutionName: exchanged.institutionName,
            updatedAt: new Date().toISOString(),
          });
        }

        let syncedNote = '';
        if (deps.ingestion.getActiveSheetId()) {
          try {
            const syncRes = await deps.ingestion.ingestWithStrategy(resolved.bank, { kind: 'pull' });
            syncedNote = isUpdateMode
              ? ` Sync logged ${syncRes.insertedCount} transaction(s).`
              : ` Initial sync logged ${syncRes.insertedCount} transaction(s).`;
          } catch {
            syncedNote = isUpdateMode
              ? ' Sync will retry shortly.'
              : ' Initial sync will retry shortly.';
          }
        }

        if (deps.notifyUser) {
          const verb = isUpdateMode ? 'Re-authenticated' : 'Linked';
          await deps
            .notifyUser(`${verb} ${institutionName} via Plaid.${syncedNote}`)
            .catch(() => {});
        }

        sendJson(res, 200, {
          ok: true,
          institutionName,
        });
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      if (err instanceof HttpError) {
        sendJson(res, err.statusCode, { error: err.message }, err.headers);
        return;
      }
      if (err instanceof ConfigurationError || err instanceof UnsupportedCurrencyError) {
        sendJson(res, 400, { error: err.message });
        return;
      }
      console.error('[http] Unhandled error:', err instanceof Error ? err.name : typeof err);
      sendJson(res, 500, { error: 'Internal server error' });
    }
  });

  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;

  return server;
}
