function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export const SHORTCUTS_PAGE_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'";

/**
 * Mobile-first iOS 27 Shortcuts setup helper page.
 * Never embeds API_AUTH_TOKEN in server HTML; lets the user optionally paste their token
 * locally inside Safari to copy ready-to-paste Bearer headers and verify authenticated /health.
 */
export function renderShortcutsSetupHtml(publicBaseUrl: string): string {
  const base = publicBaseUrl.replace(/\/+$/, '');
  const abaUrl = `${base}/api/webhooks/aba`;
  const tdUrl = `${base}/api/webhooks/td`;
  const bmoUrl = `${base}/api/webhooks/bmo`;
  const rbcUrl = `${base}/api/webhooks/rbc`;
  const batchUrl = `${base}/api/webhooks/batch`;

  const safeBase = escapeHtml(base);
  const safeAbaUrl = escapeHtml(abaUrl);
  const safeTdUrl = escapeHtml(tdUrl);
  const safeBmoUrl = escapeHtml(bmoUrl);
  const safeRbcUrl = escapeHtml(rbcUrl);
  const safeBatchUrl = escapeHtml(batchUrl);

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <title>iPhone Shortcuts Setup — Expense Tracker</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #0c0e14;
      --card: #151923;
      --surface: #1d2330;
      --border: #2a3346;
      --text: #f3f6fb;
      --muted: #98a4bc;
      --blue: #4f8cff;
      --green: #22c55e;
      --amber: #f59e0b;
      --red: #ef4444;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 20px 16px 40px;
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", sans-serif;
      line-height: 1.45;
    }
    .wrap {
      max-width: 560px;
      margin: 0 auto;
      display: flex;
      flex-direction: column;
      gap: 16px;
    }
    h1 {
      margin: 0 0 4px;
      font-size: 20px;
      font-weight: 700;
      letter-spacing: -0.02em;
    }
    .subtitle {
      margin: 0;
      font-size: 13.5px;
      color: var(--muted);
    }
    .card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 16px;
    }
    .card-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 8px;
    }
    .card h2 {
      margin: 0;
      font-size: 15.5px;
      font-weight: 650;
    }
    .pill {
      font-size: 11px;
      font-weight: 600;
      padding: 3px 8px;
      border-radius: 999px;
      background: rgba(79, 140, 255, 0.16);
      color: var(--blue);
      white-space: nowrap;
    }
    .pill.green {
      background: rgba(34, 197, 94, 0.16);
      color: var(--green);
    }
    .pill.amber {
      background: rgba(245, 158, 11, 0.16);
      color: var(--amber);
    }
    .hint {
      margin: 0 0 12px;
      font-size: 13px;
      color: var(--muted);
    }
    .field {
      margin-bottom: 10px;
    }
    .field:last-child {
      margin-bottom: 0;
    }
    .label {
      display: block;
      font-size: 11.5px;
      font-weight: 600;
      color: var(--muted);
      margin-bottom: 5px;
      text-transform: uppercase;
      letter-spacing: 0.04em;
    }
    .copy-row {
      display: flex;
      gap: 8px;
      align-items: stretch;
    }
    .mono-box {
      flex: 1;
      min-width: 0;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 10px 12px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12.5px;
      color: var(--text);
      overflow-x: auto;
      white-space: nowrap;
    }
    input.token-input {
      width: 100%;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 11px 12px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 13px;
      color: var(--text);
      outline: none;
    }
    input.token-input:focus {
      border-color: var(--blue);
    }
    button.btn {
      flex: 0 0 auto;
      border: 0;
      border-radius: 10px;
      padding: 0 14px;
      min-height: 40px;
      font-size: 13px;
      font-weight: 650;
      background: var(--blue);
      color: #fff;
      cursor: pointer;
      transition: opacity 0.15s ease, background 0.15s ease;
    }
    button.btn.secondary {
      background: var(--surface);
      border: 1px solid var(--border);
      color: var(--text);
    }
    button.btn.copied {
      background: var(--green);
      color: #06210f;
    }
    ol.steps {
      margin: 10px 0 12px;
      padding-left: 18px;
      font-size: 13px;
      color: var(--text);
      display: flex;
      flex-direction: column;
      gap: 5px;
    }
    ol.steps li {
      padding-left: 2px;
    }
    .kv-grid {
      display: grid;
      grid-template-columns: 1fr;
      gap: 8px;
      margin-top: 8px;
    }
    .kv-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 8px 10px;
      font-size: 12.5px;
    }
    .kv-item code {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      color: var(--blue);
    }
    .kv-val {
      color: var(--muted);
      font-size: 12px;
      text-align: right;
    }
    .status-line {
      margin-top: 10px;
      font-size: 12.5px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      color: var(--muted);
      word-break: break-word;
    }
    .status-line.ok { color: var(--green); }
    .status-line.err { color: var(--red); }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <h1>iPhone Shortcuts Setup</h1>
      <p class="subtitle">Server: ${safeBase} · Copy fields straight into Apple Shortcuts on iOS 27.</p>
    </header>

    <section class="card">
      <div class="card-head">
        <h2>1. Token Helper &amp; Connection Check</h2>
        <span class="pill green">Stays in Safari</span>
      </div>
      <p class="hint">Paste your <code>API_AUTH_TOKEN</code> below to build a 1-tap Bearer header and test auth live. Nothing is stored or logged.</p>
      <div class="field">
        <label class="label" for="token-input">API_AUTH_TOKEN</label>
        <input id="token-input" class="token-input" type="password" placeholder="Paste token from .env..." autocomplete="off" spellcheck="false" />
      </div>
      <div class="field">
        <span class="label">Authorization Header Value</span>
        <div class="copy-row">
          <div class="mono-box" id="bearer-preview">Bearer &lt;paste-token-above&gt;</div>
          <button class="btn" type="button" id="copy-bearer">Copy</button>
        </div>
      </div>
      <div class="field">
        <div class="copy-row">
          <button class="btn secondary" style="flex:1" type="button" id="copy-auth-key">Copy Header Name: Authorization</button>
          <button class="btn" type="button" id="test-health">Test /health</button>
        </div>
        <div id="health-status" class="status-line">Tap Test /health to verify reachability from your iPhone.</div>
      </div>
    </section>

    <section class="card">
      <div class="card-head">
        <h2>2. ABA Bank Automation</h2>
        <span class="pill">Notification Trigger</span>
      </div>
      <ol class="steps">
        <li>Open <strong>Shortcuts</strong> -&gt; <strong>Automation</strong> -&gt; <strong>+</strong> -&gt; <strong>Notification</strong>.</li>
        <li>Choose <strong>App: ABA Mobile</strong> and select <strong>Run Immediately</strong>.</li>
        <li>Add <strong>Get Contents of URL</strong>, set Method to <strong>POST</strong>, Request Body to <strong>JSON</strong>.</li>
      </ol>
      <div class="field">
        <span class="label">Webhook URL</span>
        <div class="copy-row">
          <div class="mono-box">${safeAbaUrl}</div>
          <button class="btn" type="button" data-copy="${safeAbaUrl}">Copy</button>
        </div>
      </div>
      <div class="field">
        <span class="label">JSON Body Fields (add 3 Text fields)</span>
        <div class="kv-grid">
          <div class="kv-item"><code>title</code><span class="kv-val">ABA Mobile</span><button class="btn secondary" type="button" data-copy="ABA Mobile">Copy</button></div>
          <div class="kv-item"><code>body</code><span class="kv-val">Select Shortcut Input (Body)</span><button class="btn secondary" type="button" data-copy="body">Key</button></div>
          <div class="kv-item"><code>receivedAt</code><span class="kv-val">Current Date (ISO 8601)</span><button class="btn secondary" type="button" data-copy="receivedAt">Key</button></div>
        </div>
      </div>
    </section>

    <section class="card">
      <div class="card-head">
        <h2>3. Canadian Banks (TD, BMO, RBC)</h2>
        <span class="pill green">Wallet or Notification</span>
      </div>
      <ol class="steps">
        <li>For instant Apple Pay taps: <strong>Automation</strong> -&gt; <strong>Wallet</strong> -&gt; pick your TD, BMO, or RBC card -&gt; <strong>Run Immediately</strong>.</li>
        <li>Or for online charges: <strong>Notification</strong> -&gt; <strong>App: TD MySpend, BMO, or RBC Mobile</strong> -&gt; <strong>Run Immediately</strong>.</li>
        <li>Add <strong>Get Contents of URL</strong> (<strong>POST</strong>, <strong>JSON</strong>) with the same <strong>Authorization</strong> header.</li>
      </ol>
      <div class="field">
        <span class="label">TD Webhook URL</span>
        <div class="copy-row">
          <div class="mono-box">${safeTdUrl}</div>
          <button class="btn" type="button" data-copy="${safeTdUrl}">Copy</button>
        </div>
      </div>
      <div class="field">
        <span class="label">BMO Webhook URL</span>
        <div class="copy-row">
          <div class="mono-box">${safeBmoUrl}</div>
          <button class="btn" type="button" data-copy="${safeBmoUrl}">Copy</button>
        </div>
      </div>
      <div class="field">
        <span class="label">RBC Webhook URL</span>
        <div class="copy-row">
          <div class="mono-box">${safeRbcUrl}</div>
          <button class="btn" type="button" data-copy="${safeRbcUrl}">Copy</button>
        </div>
      </div>
      <div class="field">
        <span class="label">JSON Body Fields for Wallet Trigger</span>
        <div class="kv-grid">
          <div class="kv-item"><code>source</code><span class="kv-val">apple_pay</span><button class="btn secondary" type="button" data-copy="apple_pay">Copy</button></div>
          <div class="kv-item"><code>amount</code><span class="kv-val">Shortcut Input -&gt; Amount</span><button class="btn secondary" type="button" data-copy="amount">Key</button></div>
          <div class="kv-item"><code>currency</code><span class="kv-val">CAD</span><button class="btn secondary" type="button" data-copy="CAD">Copy</button></div>
          <div class="kv-item"><code>merchant</code><span class="kv-val">Shortcut Input -&gt; Merchant</span><button class="btn secondary" type="button" data-copy="merchant">Key</button></div>
          <div class="kv-item"><code>card</code><span class="kv-val">TD Visa / BMO Mastercard / RBC Visa</span><button class="btn secondary" type="button" data-copy="TD Visa">Copy</button></div>
        </div>
      </div>
    </section>

    <section class="card">
      <div class="card-head">
        <h2>4. Offline Queue Batch Endpoint</h2>
        <span class="pill amber">Optional 7:45 PM Flush</span>
      </div>
      <p class="hint">If you queue offline events to a local JSON array while flying, POST <code>{"events":[...]}</code> here with the same Bearer header.</p>
      <div class="field">
        <span class="label">Batch Webhook URL</span>
        <div class="copy-row">
          <div class="mono-box">${safeBatchUrl}</div>
          <button class="btn" type="button" data-copy="${safeBatchUrl}">Copy</button>
        </div>
      </div>
    </section>
  </div>

  <script>
    async function copyText(text, btn) {
      try {
        await navigator.clipboard.writeText(text);
      } catch {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
      }
      const prev = btn.textContent;
      btn.textContent = 'Copied';
      btn.classList.add('copied');
      setTimeout(() => {
        btn.textContent = prev;
        btn.classList.remove('copied');
      }, 1400);
    }

    document.querySelectorAll('[data-copy]').forEach((btn) => {
      btn.addEventListener('click', () => copyText(btn.getAttribute('data-copy') || '', btn));
    });

    const tokenInput = document.getElementById('token-input');
    const bearerPreview = document.getElementById('bearer-preview');
    const copyBearerBtn = document.getElementById('copy-bearer');
    const copyAuthKeyBtn = document.getElementById('copy-auth-key');
    const testHealthBtn = document.getElementById('test-health');
    const healthStatus = document.getElementById('health-status');

    function currentBearer() {
      const val = (tokenInput.value || '').trim();
      return val ? 'Bearer ' + val : '';
    }

    tokenInput.addEventListener('input', () => {
      const val = (tokenInput.value || '').trim();
      bearerPreview.textContent = val ? 'Bearer ' + val.slice(0, 6) + '...' + val.slice(-4) : 'Bearer <paste-token-above>';
    });

    copyBearerBtn.addEventListener('click', () => {
      const b = currentBearer();
      if (!b) {
        healthStatus.className = 'status-line err';
        healthStatus.textContent = 'Paste API_AUTH_TOKEN first.';
        tokenInput.focus();
        return;
      }
      copyText(b, copyBearerBtn);
    });

    copyAuthKeyBtn.addEventListener('click', () => copyText('Authorization', copyAuthKeyBtn));

    testHealthBtn.addEventListener('click', async () => {
      healthStatus.className = 'status-line';
      healthStatus.textContent = 'Testing /health...';
      try {
        const headers = {};
        const b = currentBearer();
        if (b) headers['Authorization'] = b;
        const res = await fetch('/health', { headers });
        const text = await res.text();
        healthStatus.className = res.ok ? 'status-line ok' : 'status-line err';
        healthStatus.textContent = 'HTTP ' + res.status + ' ' + text;
      } catch (err) {
        healthStatus.className = 'status-line err';
        healthStatus.textContent = 'Network error: ' + (err && err.message ? err.message : String(err));
      }
    });
  </script>
</body>
</html>`;
}
