import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { URL } from 'node:url';
import {
  extractSignedLinkTokenInfo,
  verifyApiToken,
  verifySignedLinkToken,
} from '../auth/guard.js';
import type { BankStrategyFactory } from '../banks/factory.js';
import type { TdPlaidGateway } from '../banks/td/plaidClient.js';
import type { BudgetService } from '../budget/budgetService.js';
import type { TrackerStore } from '../db/store.js';
import { UnsupportedCurrencyError } from '../fx/converter.js';
import { ConfigurationError, type IngestionService } from '../pipeline/ingestionService.js';
import { formatCurrencyAmount, formatFiat } from '../summary/summaryService.js';
import { renderShortcutsSetupHtml, SHORTCUTS_PAGE_CSP } from './shortcutsPage.js';

export interface RateLimitConfig {
  webhookPerMinute: number;
  plaidPerMinute: number;
}

export interface HttpServerDeps {
  apiAuthToken: string;
  allowedTelegramUserId: number;
  publicBaseUrl?: string;
  factory: BankStrategyFactory;
  ingestion: IngestionService;
  store: TrackerStore;
  plaid: TdPlaidGateway;
  budgetService?: BudgetService;
  notifyUser?: (text: string) => Promise<void>;
  rateLimit?: RateLimitConfig | false;
}

export const MAX_BODY_BYTES = 256 * 1024;
export const MAX_BATCH_EVENTS = 200;
const DEFAULT_RATE_LIMIT: RateLimitConfig = {
  webhookPerMinute: 60,
  plaidPerMinute: 15,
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

function safeJsonForScript(value: string): string {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

function renderPlaidLinkHtml(linkToken: string, authToken: string): string {
  const safeLinkToken = safeJsonForScript(linkToken);
  const safeAuthToken = safeJsonForScript(authToken);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Link TD Canada Account</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, sans-serif; max-width: 480px; margin: 48px auto; padding: 0 20px; color: #111; }
    button { background: #008a00; color: #fff; border: 0; padding: 12px 20px; font-size: 16px; border-radius: 6px; cursor: pointer; }
    #status { margin-top: 16px; font-size: 14px; color: #333; }
  </style>
  <script src="https://cdn.plaid.com/link/v2/stable/link-initialize.js"></script>
</head>
<body>
  <h2>Connect TD Canada via Plaid</h2>
  <p>This one-time link connects your TD Canada card to your personal homeserver expense tracker.</p>
  <button id="link-btn">Connect TD Canada</button>
  <p id="status"></p>
  <script>
    const statusEl = document.getElementById('status');
    const handler = Plaid.create({
      token: ${safeLinkToken},
      onSuccess: async function(public_token) {
        statusEl.textContent = 'Saving connection...';
        const res = await fetch('/api/plaid/exchange', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ publicToken: public_token, token: ${safeAuthToken} })
        });
        const data = await res.json();
        if (res.ok) {
          statusEl.textContent = 'Connected to ' + data.institutionName + '. You can close this tab and return to Telegram.';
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
    document.getElementById('link-btn').addEventListener('click', () => handler.open());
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
    bucket: 'webhook' | 'plaid',
  ): boolean => {
    if (!rateLimiter || !rateLimitConfig) return true;
    const limit =
      bucket === 'webhook' ? rateLimitConfig.webhookPerMinute : rateLimitConfig.plaidPerMinute;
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
        const insertedEntries: Array<{ text: string; fingerprints: string[] }> = [];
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
          const insertedLines = insertedEntries.map((item) => {
            const isQueued =
              Boolean(flush?.error) && deps.store.countUnsyncedByFingerprints(item.fingerprints) > 0;
            return isQueued ? `${item.text} [queued]` : item.text;
          });
          const budgetAlerts = deps.budgetService ? deps.budgetService.checkThresholdAlerts() : [];
          if (budgetAlerts.length > 0) {
            insertedLines.push('', ...budgetAlerts);
          }
          await deps.notifyUser(insertedLines.join('\n')).catch(() => {});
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
          const queuedNote = summary.queuedOutboxCount > 0 ? ' [queued]' : '';
          const lines = summary.insertedTransactions.map((tx) => {
            const sign = tx.direction === 'refund' ? '-' : '';
            return `Logged [${tx.bank.toUpperCase()}] ${tx.merchant}: ${sign}${formatCurrencyAmount(Math.abs(tx.originalAmount), tx.originalCurrency)} (${formatFiat(tx.amountUsd, 'USD')} / ${formatFiat(tx.amountCad, 'CAD')})${queuedNote}`;
          });
          const budgetAlerts = deps.budgetService ? deps.budgetService.checkThresholdAlerts() : [];
          if (budgetAlerts.length > 0) {
            lines.push('', ...budgetAlerts);
          }
          await deps.notifyUser(lines.join('\n')).catch(() => {});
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

      // One-time signed browser page to link TD Canada via Plaid Free Trial
      if (url.pathname === '/plaid/link') {
        if (req.method !== 'GET') {
          sendMethodNotAllowed(res, 'GET');
          return;
        }
        if (!enforceRateLimit(req, res, 'plaid')) {
          return;
        }
        const token = url.searchParams.get('token');
        if (!verifySignedLinkToken(token, deps.apiAuthToken, 'plaid-link-td')) {
          sendJson(res, 401, {
            error: 'Invalid or expired link token. Run /link_td in Telegram for a fresh link.',
          });
          return;
        }

        const linkToken = await deps.plaid.createLinkToken(String(deps.allowedTelegramUserId));
        const html = renderPlaidLinkHtml(linkToken, token!);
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

        const tokenInfo = extractSignedLinkTokenInfo(token, deps.apiAuthToken, 'plaid-link-td');
        if (!tokenInfo) {
          sendJson(res, 401, { error: 'Invalid or expired link token' });
          return;
        }
        if (!publicToken) {
          sendJson(res, 400, { error: 'publicToken is required' });
          return;
        }
        if (!deps.store.consumeLinkNonce(tokenInfo.nonce, tokenInfo.expiresAt)) {
          sendJson(res, 401, { error: 'Link token has already been used' });
          return;
        }

        const exchanged = await deps.plaid.exchangePublicToken(publicToken);
        deps.store.savePlaidConnection({
          bank: 'td',
          itemId: exchanged.itemId,
          accessToken: exchanged.accessToken,
          cursor: null,
          institutionName: exchanged.institutionName,
          updatedAt: new Date().toISOString(),
        });

        let syncedNote = '';
        if (deps.ingestion.getActiveSheetId()) {
          try {
            const syncRes = await deps.ingestion.ingestWithStrategy('td', { kind: 'pull' });
            syncedNote = ` Initial sync logged ${syncRes.insertedCount} transaction(s).`;
          } catch {
            syncedNote = ' Initial sync will retry shortly.';
          }
        }

        if (deps.notifyUser) {
          await deps
            .notifyUser(`Linked ${exchanged.institutionName} via Plaid.${syncedNote}`)
            .catch(() => {});
        }

        sendJson(res, 200, {
          ok: true,
          institutionName: exchanged.institutionName,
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
