export const DASHBOARD_PAGE_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:";

function safeJsonForScript(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

export function renderDashboardHtml(options: {
  initialSignedToken?: string | null;
  tokenInvalid?: boolean;
}): string {
  const bootConfig = safeJsonForScript({
    signedToken: options.initialSignedToken ?? null,
    tokenInvalid: Boolean(options.tokenInvalid),
  });

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <title>Montreal Expense Ledger</title>
  <style>
    :root {
      color-scheme: light;
      --bg: #f6f7f9;
      --surface: #ffffff;
      --surface-alt: #f0f3f7;
      --border: #dfe4ec;
      --border-strong: #c6cfdd;
      --ink: #111827;
      --muted: #526071;
      --accent: #0066ad;
      --accent-soft: rgba(0, 102, 173, 0.10);
      --accent-ink: #ffffff;
      --green: #157f4d;
      --green-soft: rgba(21, 127, 77, 0.12);
      --amber: #b86209;
      --amber-soft: rgba(184, 98, 9, 0.12);
      --red: #b91c1c;
      --red-soft: rgba(185, 28, 28, 0.11);
      --purple: #6d28d9;
      --bar-spent: #0066ad;
      --bar-fixed: #0f766e;
      --bar-var: #d97706;
      --bar-buffer: #157f4d;
      --radius: 10px;
      --radius-sm: 6px;
      --font-sans: "Inter", -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", sans-serif;
    }

    [data-theme="dark"] {
      color-scheme: dark;
      --bg: #0e1117;
      --surface: #151a23;
      --surface-alt: #1c2330;
      --border: #263042;
      --border-strong: #37455e;
      --ink: #ecf1f8;
      --muted: #8e9bb0;
      --accent: #3b9eff;
      --accent-soft: rgba(59, 158, 255, 0.15);
      --accent-ink: #07131f;
      --green: #2fd07d;
      --green-soft: rgba(47, 208, 125, 0.15);
      --amber: #f3a83b;
      --amber-soft: rgba(243, 168, 59, 0.16);
      --red: #f26363;
      --red-soft: rgba(242, 99, 99, 0.16);
      --purple: #a78bfa;
      --bar-spent: #3b9eff;
      --bar-fixed: #14b8a6;
      --bar-var: #f59e0b;
      --bar-buffer: #2fd07d;
    }

    * { box-sizing: border-box; }
    html, body { margin: 0; padding: 0; }
    body {
      background: var(--bg);
      color: var(--ink);
      font-family: var(--font-sans);
      font-size: 14px;
      line-height: 1.5;
      -webkit-font-smoothing: antialiased;
    }
    .num { font-variant-numeric: tabular-nums; }
    button, input, select { font-family: inherit; font-size: inherit; color: inherit; }
    button:focus-visible, input:focus-visible, select:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 2px;
    }

    /* Unlock gate */
    .gate-wrap {
      min-height: 480px;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 64px 16px;
    }
    .gate-box {
      width: 100%;
      max-width: 420px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 28px 24px;
    }
    .gate-box h1 {
      margin: 0 0 8px;
      font-size: 20px;
      font-weight: 700;
      letter-spacing: -0.02em;
    }
    .gate-box p {
      margin: 0 0 18px;
      color: var(--muted);
      font-size: 13.5px;
    }
    .gate-error {
      margin: 0 0 14px;
      padding: 10px 12px;
      border-radius: var(--radius-sm);
      background: var(--red-soft);
      color: var(--red);
      font-size: 13px;
    }

    /* App shell */
    .shell {
      max-width: 1120px;
      margin: 0 auto;
      padding: 20px 20px 56px;
    }
    @media (max-width: 640px) {
      .shell { padding: 14px 12px 44px; }
    }

    .topbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
      margin-bottom: 18px;
    }
    .brand {
      display: flex;
      align-items: baseline;
      gap: 12px;
      flex-wrap: wrap;
    }
    .brand h1 {
      margin: 0;
      font-size: 20px;
      font-weight: 700;
      letter-spacing: -0.02em;
    }
    .brand-meta {
      font-size: 13px;
      color: var(--muted);
    }
    .top-actions {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }

    /* Buttons */
    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      height: 36px;
      padding: 0 13px;
      border-radius: var(--radius-sm);
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--ink);
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
      white-space: nowrap;
      transition: border-color 0.14s ease, background 0.14s ease;
    }
    .btn:hover { border-color: var(--border-strong); background: var(--surface-alt); }
    .btn:disabled { opacity: 0.55; cursor: not-allowed; }
    .btn.primary {
      background: var(--accent);
      border-color: var(--accent);
      color: var(--accent-ink);
    }
    .btn.primary:hover { filter: brightness(1.06); background: var(--accent); }
    .btn.danger {
      color: var(--red);
      border-color: var(--border);
    }
    .btn.danger:hover { background: var(--red-soft); border-color: var(--red); }
    .btn.sm { height: 30px; padding: 0 10px; font-size: 12px; }
    .btn.xs { height: 26px; padding: 0 8px; font-size: 11.5px; }

    /* Hero Runway Ledger Strip */
    .runway-strip {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 20px 22px;
      margin-bottom: 18px;
    }
    .runway-top {
      display: flex;
      justify-content: space-between;
      align-items: flex-end;
      gap: 20px;
      flex-wrap: wrap;
      margin-bottom: 16px;
    }
    .runway-main-label {
      font-size: 13px;
      color: var(--muted);
      margin-bottom: 2px;
    }
    .runway-figure {
      font-size: 32px;
      font-weight: 750;
      letter-spacing: -0.03em;
      line-height: 1.1;
    }
    .runway-sub {
      font-size: 13px;
      color: var(--muted);
      margin-top: 4px;
    }
    .runway-metrics {
      display: flex;
      gap: 24px;
      flex-wrap: wrap;
      align-items: flex-end;
    }
    .rm-item {
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .rm-label { font-size: 12px; color: var(--muted); }
    .rm-val { font-size: 18px; font-weight: 700; letter-spacing: -0.01em; }
    .verdict {
      display: inline-flex;
      align-items: center;
      padding: 4px 10px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 650;
    }
    .verdict.ok { background: var(--green-soft); color: var(--green); }
    .verdict.tight { background: var(--amber-soft); color: var(--amber); }
    .verdict.risk { background: var(--red-soft); color: var(--red); }

    .alloc-track {
      display: flex;
      width: 100%;
      height: 16px;
      border-radius: 6px;
      overflow: hidden;
      gap: 2px;
      background: var(--surface-alt);
      margin-bottom: 10px;
    }
    .alloc-seg { height: 100%; transition: width 0.18s ease; }
    .alloc-legend {
      display: flex;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
      font-size: 12.5px;
      color: var(--muted);
    }
    .alloc-leg-item {
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }
    .alloc-leg-item strong { color: var(--ink); font-weight: 650; }
    .swatch {
      width: 10px;
      height: 10px;
      border-radius: 3px;
      flex-shrink: 0;
    }

    /* Navigation tabs */
    .tabs {
      display: flex;
      gap: 4px;
      border-bottom: 1px solid var(--border);
      margin-bottom: 18px;
      overflow-x: auto;
    }
    .tab-btn {
      position: relative;
      border: 0;
      background: transparent;
      padding: 10px 14px;
      font-size: 13.5px;
      font-weight: 600;
      color: var(--muted);
      cursor: pointer;
      white-space: nowrap;
    }
    .tab-btn:hover { color: var(--ink); }
    .tab-btn.active { color: var(--accent); }
    .tab-btn.active::after {
      content: "";
      position: absolute;
      left: 0;
      right: 0;
      bottom: -1px;
      height: 2px;
      background: var(--accent);
    }
    .tab-count {
      display: inline-block;
      margin-left: 6px;
      padding: 1px 6px;
      border-radius: 999px;
      font-size: 11px;
      background: var(--surface-alt);
      color: var(--muted);
    }
    .tab-btn.active .tab-count {
      background: var(--accent-soft);
      color: var(--accent);
    }

    /* Panels & grid */
    .overview-grid {
      display: grid;
      grid-template-columns: minmax(0, 1.2fr) minmax(0, 0.8fr);
      gap: 18px;
      align-items: start;
    }
    @media (max-width: 860px) {
      .overview-grid { grid-template-columns: 1fr; }
    }
    .col-stack { display: flex; flex-direction: column; gap: 18px; min-width: 0; }
    .panel {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 18px 20px;
      min-width: 0;
    }
    @media (max-width: 640px) {
      .panel { padding: 14px; }
    }
    .panel-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
      margin-bottom: 14px;
      flex-wrap: wrap;
    }
    .panel-head h2 {
      margin: 0;
      font-size: 15px;
      font-weight: 700;
      letter-spacing: -0.01em;
    }
    .panel-hint {
      font-size: 12.5px;
      color: var(--muted);
    }

    /* Monthly blueprint bars */
    .group-label {
      font-size: 12px;
      font-weight: 650;
      color: var(--muted);
      margin: 12px 0 8px;
      display: flex;
      justify-content: space-between;
    }
    .group-label:first-of-type { margin-top: 0; }
    .bp-rows { display: flex; flex-direction: column; gap: 10px; }
    .bp-row {
      display: grid;
      grid-template-columns: 140px minmax(0, 1fr) 118px;
      align-items: center;
      gap: 12px;
    }
    @media (max-width: 520px) {
      .bp-row { grid-template-columns: 118px minmax(0, 1fr) 84px; gap: 8px; }
    }
    .bp-name {
      font-size: 13px;
      font-weight: 550;
      display: flex;
      align-items: center;
      gap: 6px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .bp-track {
      height: 10px;
      background: var(--surface-alt);
      border-radius: 5px;
      overflow: hidden;
    }
    .bp-fill { height: 100%; border-radius: 5px; }
    .bp-amt {
      font-size: 12.5px;
      text-align: right;
      color: var(--muted);
      white-space: nowrap;
    }
    .bp-amt strong { color: var(--ink); font-weight: 650; }
    .chip {
      display: inline-flex;
      align-items: center;
      padding: 1px 6px;
      border-radius: 4px;
      font-size: 11px;
      font-weight: 600;
      background: var(--surface-alt);
      color: var(--muted);
    }
    .chip.blue { background: var(--accent-soft); color: var(--accent); }
    .chip.green { background: var(--green-soft); color: var(--green); }
    .chip.amber { background: var(--amber-soft); color: var(--amber); }
    .chip.red { background: var(--red-soft); color: var(--red); }

    /* Simulator */
    .preset-row {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 8px;
      margin-bottom: 14px;
    }
    .preset-btn {
      padding: 8px 6px;
      border-radius: var(--radius-sm);
      border: 1px solid var(--border);
      background: var(--surface);
      cursor: pointer;
      text-align: center;
      transition: border-color 0.14s ease, background 0.14s ease;
    }
    .preset-btn:hover { background: var(--surface-alt); }
    .preset-btn.active {
      border-color: var(--accent);
      background: var(--accent-soft);
    }
    .preset-btn strong { display: block; font-size: 13px; }
    .preset-btn span { font-size: 11.5px; color: var(--muted); }
    .slider-wrap { margin-bottom: 14px; }
    .slider-head {
      display: flex;
      justify-content: space-between;
      align-items: baseline;
      margin-bottom: 6px;
    }
    .slider-val { font-size: 20px; font-weight: 700; }
    input[type="range"] {
      width: 100%;
      accent-color: var(--accent);
      cursor: pointer;
    }
    .sim-stats {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 10px;
      margin-bottom: 14px;
      padding: 12px;
      border-radius: var(--radius-sm);
      background: var(--surface-alt);
    }
    .sim-stat-label { font-size: 11.5px; color: var(--muted); }
    .sim-stat-val { font-size: 15px; font-weight: 700; }

    /* Charts */
    .chart-box {
      width: 100%;
      overflow-x: auto;
    }
    .chart-svg {
      display: block;
      width: 100%;
      height: 196px;
    }
    .cat-list { display: flex; flex-direction: column; gap: 10px; }
    .cat-row {
      display: grid;
      grid-template-columns: 128px minmax(0, 1fr) 84px;
      gap: 10px;
      align-items: center;
      cursor: pointer;
      padding: 4px 6px;
      margin: 0 -6px;
      border-radius: var(--radius-sm);
    }
    .cat-row:hover { background: var(--surface-alt); }
    .cat-label { font-size: 13px; font-weight: 550; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .cat-val { text-align: right; font-size: 13px; font-weight: 650; }

    /* Big expenses & quick triage */
    .list-compact { display: flex; flex-direction: column; gap: 8px; }
    .compact-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 9px 10px;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
    }
    .compact-item.ignored {
      opacity: 0.62;
      background: var(--surface-alt);
    }
    .compact-main { min-width: 0; flex: 1; }
    .compact-title {
      font-size: 13px;
      font-weight: 600;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .compact-meta { font-size: 12px; color: var(--muted); }
    .compact-right {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-shrink: 0;
    }
    .compact-amt { font-size: 13px; font-weight: 700; text-align: right; }
    .ignored .compact-amt { text-decoration: line-through; color: var(--muted); }

    /* Transactions table & filters */
    .toolbar {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
      margin-bottom: 14px;
    }
    .filter-pills { display: flex; gap: 6px; flex-wrap: wrap; }
    .pill-btn {
      height: 30px;
      padding: 0 11px;
      border-radius: 999px;
      border: 1px solid var(--border);
      background: var(--surface);
      font-size: 12.5px;
      font-weight: 600;
      color: var(--muted);
      cursor: pointer;
    }
    .pill-btn.active {
      background: var(--accent-soft);
      border-color: var(--accent);
      color: var(--accent);
    }
    .filter-controls {
      display: flex;
      gap: 8px;
      flex-wrap: wrap;
      align-items: center;
    }
    .input, .select {
      height: 34px;
      padding: 0 10px;
      border-radius: var(--radius-sm);
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--ink);
      font-size: 13px;
    }
    .table-wrap { overflow-x: auto; }
    table.ledger {
      width: 100%;
      border-collapse: collapse;
      min-width: 760px;
    }
    table.ledger th {
      text-align: left;
      font-size: 12px;
      font-weight: 650;
      color: var(--muted);
      padding: 9px 10px;
      border-bottom: 1px solid var(--border);
      white-space: nowrap;
    }
    table.ledger th.right, table.ledger td.right { text-align: right; }
    table.ledger td {
      padding: 10px;
      border-bottom: 1px solid var(--border);
      vertical-align: middle;
      font-size: 13px;
    }
    table.ledger tr.ignored-row td {
      opacity: 0.6;
      background: var(--surface-alt);
    }
    table.ledger tr.ignored-row td.amt-cell {
      text-decoration: line-through;
      color: var(--muted);
    }
    .tx-merchant { font-weight: 600; }
    .tx-note { font-size: 11.5px; color: var(--muted); max-width: 240px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .row-actions {
      display: inline-flex;
      gap: 6px;
      align-items: center;
      justify-content: flex-end;
    }
    .toggle-pill {
      height: 26px;
      padding: 0 9px;
      border-radius: 999px;
      border: 1px solid transparent;
      font-size: 11.5px;
      font-weight: 650;
      cursor: pointer;
    }
    .toggle-pill.counted { background: var(--green-soft); color: var(--green); }
    .toggle-pill.ignored { background: var(--red-soft); color: var(--red); }
    .toggle-pill.fixed-on { background: var(--accent-soft); color: var(--accent); }
    .toggle-pill.fixed-off { background: var(--surface-alt); color: var(--muted); border-color: var(--border); }

    /* Budget & bills forms */
    .budget-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 18px;
    }
    @media (max-width: 780px) {
      .budget-grid { grid-template-columns: 1fr; }
    }
    .form-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 12px;
      margin-bottom: 14px;
    }
    @media (max-width: 500px) {
      .form-grid { grid-template-columns: 1fr; }
    }
    .field { display: flex; flex-direction: column; gap: 5px; }
    .field label { font-size: 12.5px; font-weight: 600; color: var(--muted); }
    .field .input, .field .select { width: 100%; height: 36px; }
    .bill-list { display: flex; flex-direction: column; gap: 8px; margin-bottom: 14px; }
    .bill-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 9px 12px;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
    }
    .inline-add {
      display: flex;
      gap: 8px;
      flex-wrap: wrap;
    }
    .inline-add .input { flex: 1; min-width: 120px; }

    /* Modal */
    .modal-backdrop {
      position: fixed;
      inset: 0;
      background: rgba(15, 23, 42, 0.55);
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 16px;
      z-index: 50;
    }
    .modal {
      width: 100%;
      max-width: 480px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 20px 22px;
      max-height: 680px;
      overflow-y: auto;
    }
    .modal-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 14px;
    }
    .modal-head h3 { margin: 0; font-size: 16px; font-weight: 700; }
    .modal-foot {
      display: flex;
      justify-content: flex-end;
      gap: 8px;
      margin-top: 16px;
    }

    /* Toast */
    .toast {
      position: fixed;
      right: 18px;
      bottom: 18px;
      max-width: 360px;
      padding: 11px 14px;
      border-radius: var(--radius-sm);
      background: var(--ink);
      color: var(--bg);
      font-size: 13px;
      font-weight: 550;
      z-index: 80;
      opacity: 0;
      transform: translateY(8px);
      pointer-events: none;
      transition: opacity 0.16s ease, transform 0.16s ease;
    }
    .toast.show { opacity: 1; transform: translateY(0); }
    .toast.err { background: var(--red); color: #fff; }
    .hidden { display: none !important; }
  </style>
</head>
<body>
  <div id="gate" class="gate-wrap hidden">
    <div class="gate-box">
      <h1>Montreal Expense Ledger</h1>
      <p>Enter your API auth token to unlock live budget pacing, charts, and transaction controls. Or run <code>/dashboard</code> in Telegram for a 1-tap signed link.</p>
      <div id="gate-error" class="gate-error hidden"></div>
      <form id="gate-form">
        <div class="field" style="margin-bottom: 14px;">
          <label for="gate-token">API auth token</label>
          <input id="gate-token" class="input" type="password" placeholder="Paste API_AUTH_TOKEN" autocomplete="off" required />
        </div>
        <button class="btn primary" type="submit" style="width: 100%;">Unlock dashboard</button>
      </form>
    </div>
  </div>

  <div id="app" class="shell hidden">
    <header class="topbar">
      <div class="brand">
        <h1 id="sheet-heading">Montreal Expense Ledger</h1>
        <span id="stay-range" class="brand-meta">Loading stay dates...</span>
      </div>
      <div class="top-actions">
        <button id="btn-sync" class="btn" type="button">Sync Sheet</button>
        <button id="btn-add" class="btn primary" type="button">Add expense</button>
        <button id="btn-theme" class="btn" type="button" title="Toggle light or dark theme">Dark mode</button>
        <button id="btn-lock" class="btn hidden" type="button">Lock</button>
      </div>
    </header>

    <section class="runway-strip" aria-label="Budget runway overview">
      <div class="runway-top">
        <div>
          <div class="runway-main-label" id="hero-label">Remaining cash</div>
          <div class="runway-figure num" id="hero-remaining">$0.00 CAD</div>
          <div class="runway-sub num" id="hero-sub">Loading budget state...</div>
        </div>
        <div class="runway-metrics">
          <div class="rm-item">
            <span class="rm-label">Safe daily variable</span>
            <span class="rm-val num" id="hero-safe-daily">$0.00/day</span>
          </div>
          <div class="rm-item">
            <span class="rm-label">Current variable pace</span>
            <span class="rm-val num" id="hero-var-pace">$0.00/day</span>
          </div>
          <div class="rm-item">
            <span class="rm-label">Projected ending buffer</span>
            <span class="rm-val num" id="hero-buffer">$0.00</span>
          </div>
          <div class="rm-item">
            <span class="rm-label">Status</span>
            <span id="hero-verdict" class="verdict ok">On track</span>
          </div>
        </div>
      </div>

      <div class="alloc-track" id="alloc-track"></div>
      <div class="alloc-legend num" id="alloc-legend"></div>
    </section>

    <nav class="tabs" role="tablist">
      <button class="tab-btn active" data-tab="overview" role="tab" aria-selected="true">Overview</button>
      <button class="tab-btn" data-tab="transactions" role="tab" aria-selected="false">Transactions <span id="tab-tx-count" class="tab-count num">0</span></button>
      <button class="tab-btn" data-tab="budget" role="tab" aria-selected="false">Budget &amp; bills</button>
    </nav>

    <!-- TAB 1: OVERVIEW -->
    <section id="tab-overview" class="overview-grid">
      <div class="col-stack">
        <div class="panel">
          <div class="panel-head">
            <h2>Monthly blueprint</h2>
            <select id="overview-month" class="select" aria-label="Select month"></select>
          </div>
          <div id="blueprint-body"></div>
        </div>

        <div class="panel">
          <div class="panel-head">
            <h2>Daily spending timeline</h2>
            <div style="display:flex;align-items:center;gap:8px;">
              <span id="daily-chart-meta" class="panel-hint num"></span>
              <select id="daily-scope" class="select" style="height:28px;font-size:12px;" aria-label="Daily chart scope">
                <option value="variable">Variable only</option>
                <option value="all">Include fixed</option>
              </select>
            </div>
          </div>
          <div class="chart-box" id="daily-chart"></div>
        </div>

        <div class="panel">
          <div class="panel-head">
            <h2>Spend by category</h2>
            <span id="cat-scope-label" class="panel-hint">Click any category to filter ledger</span>
          </div>
          <div id="category-bars" class="cat-list"></div>
        </div>
      </div>

      <div class="col-stack">
        <div class="panel">
          <div class="panel-head">
            <h2>Monthly pace simulator</h2>
            <span class="panel-hint">Preview before saving</span>
          </div>
          <div class="preset-row">
            <button type="button" class="preset-btn" data-preset="1200">
              <strong>Lean</strong>
              <span class="num">$1,200/mo</span>
            </button>
            <button type="button" class="preset-btn active" data-preset="1400">
              <strong>Optimal</strong>
              <span class="num">$1,400/mo</span>
            </button>
            <button type="button" class="preset-btn" data-preset="1600">
              <strong>Comfortable</strong>
              <span class="num">$1,600/mo</span>
            </button>
          </div>
          <div class="slider-wrap">
            <div class="slider-head">
              <label for="sim-slider" class="panel-hint">Monthly cap target</label>
              <span id="sim-cap-label" class="slider-val num">$1,400 CAD</span>
            </div>
            <input id="sim-slider" type="range" min="900" max="2200" step="20" value="1400" />
          </div>
          <div class="sim-stats num">
            <div>
              <div class="sim-stat-label">Monthly fixed floor</div>
              <div class="sim-stat-val" id="sim-fixed">$650</div>
            </div>
            <div>
              <div class="sim-stat-label">Daily variable allowance</div>
              <div class="sim-stat-val" id="sim-daily">$24.85/day</div>
            </div>
            <div>
              <div class="sim-stat-label">Projected stay total</div>
              <div class="sim-stat-val" id="sim-total">$10,704</div>
            </div>
            <div>
              <div class="sim-stat-label">Ending safety buffer</div>
              <div class="sim-stat-val" id="sim-buffer">$1,996</div>
            </div>
          </div>
          <button id="btn-apply-sim" class="btn primary" type="button" style="width: 100%;">Save as monthly limit</button>
        </div>

        <div class="panel">
          <div class="panel-head">
            <h2>Big expenses</h2>
            <span id="big-exp-meta" class="panel-hint num"></span>
          </div>
          <div id="big-expenses" class="list-compact"></div>
        </div>

        <div class="panel">
          <div class="panel-head">
            <h2>Recent duplicate triage</h2>
            <button id="btn-see-all-tx" class="btn xs" type="button">View all</button>
          </div>
          <div id="recent-triage" class="list-compact"></div>
        </div>
      </div>
    </section>

    <!-- TAB 2: TRANSACTIONS -->
    <section id="tab-transactions" class="panel hidden">
      <div class="toolbar">
        <div class="filter-pills" id="tx-status-pills">
          <button class="pill-btn active" data-filter="all" type="button">All</button>
          <button class="pill-btn" data-filter="counted" type="button">Counted</button>
          <button class="pill-btn" data-filter="ignored" type="button">Ignored</button>
          <button class="pill-btn" data-filter="fixed" type="button">Fixed</button>
        </div>
        <div class="filter-controls">
          <select id="filter-bank" class="select" aria-label="Filter by bank">
            <option value="all">All cards</option>
            <option value="aba">ABA Bank</option>
            <option value="td">TD Canada</option>
            <option value="bmo">BMO</option>
            <option value="rbc">RBC</option>
          </select>
          <select id="filter-category" class="select" aria-label="Filter by category">
            <option value="all">All categories</option>
          </select>
          <input id="filter-search" class="input" type="search" placeholder="Search merchant or note" />
        </div>
      </div>
      <div class="panel-hint num" id="tx-table-summary" style="margin-bottom: 10px;"></div>
      <div class="table-wrap">
        <table class="ledger">
          <thead>
            <tr>
              <th>Date</th>
              <th>Merchant</th>
              <th>Card</th>
              <th>Category</th>
              <th class="right">Original</th>
              <th class="right">CAD</th>
              <th class="right">USD</th>
              <th class="right">Controls</th>
            </tr>
          </thead>
          <tbody id="tx-tbody"></tbody>
        </table>
      </div>
    </section>

    <!-- TAB 3: BUDGET & FIXED BILLS -->
    <section id="tab-budget" class="budget-grid hidden">
      <div class="panel">
        <div class="panel-head">
          <h2>Stay budget settings</h2>
          <span class="panel-hint">Saved straight to SQLite</span>
        </div>
        <form id="budget-form">
          <div class="form-grid">
            <div class="field">
              <label for="cfg-currency">Budget currency</label>
              <select id="cfg-currency" class="select">
                <option value="CAD">CAD</option>
                <option value="USD">USD</option>
              </select>
            </div>
            <div class="field">
              <label for="cfg-total">Total stay budget</label>
              <input id="cfg-total" class="input num" type="number" step="0.01" min="0" placeholder="12700" />
            </div>
            <div class="field">
              <label for="cfg-monthly">Monthly limit</label>
              <input id="cfg-monthly" class="input num" type="number" step="0.01" min="0" placeholder="1400" />
            </div>
            <div class="field">
              <label for="cfg-start">Start date</label>
              <input id="cfg-start" class="input num" type="date" />
            </div>
            <div class="field">
              <label for="cfg-end">End date</label>
              <input id="cfg-end" class="input num" type="date" />
            </div>
          </div>
          <button class="btn primary" type="submit">Save budget settings</button>
        </form>
      </div>

      <div class="panel">
        <div class="panel-head">
          <h2>Monthly fixed bills</h2>
          <span id="fixed-sum-label" class="panel-hint num">$0/mo</span>
        </div>
        <div id="fixed-bills-list" class="bill-list"></div>
        <form id="add-bill-form" class="inline-add">
          <input id="new-bill-name" class="input" type="text" placeholder="Bill name (e.g. Rent)" maxlength="40" required />
          <input id="new-bill-amount" class="input num" type="number" step="0.01" min="0.01" placeholder="Amount" required style="max-width: 120px;" />
          <button class="btn primary" type="submit">Add bill</button>
        </form>
      </div>

      <div class="panel" style="grid-column: 1 / -1;">
        <div class="panel-head">
          <h2>Monthly variable category targets</h2>
          <span id="var-targets-sum" class="panel-hint num"></span>
        </div>
        <div id="cat-targets-list" class="form-grid" style="grid-template-columns: repeat(auto-fill, minmax(210px, 1fr));"></div>
        <div style="display: flex; gap: 8px; flex-wrap: wrap; align-items: center; justify-content: space-between; margin-top: 8px;">
          <div class="inline-add" style="flex: 1; max-width: 440px;">
            <input id="new-target-cat" class="input" type="text" placeholder="Add category target" maxlength="48" />
            <input id="new-target-amt" class="input num" type="number" step="1" min="0" placeholder="Monthly amount" style="max-width: 140px;" />
            <button id="btn-add-target" class="btn" type="button">Add target</button>
          </div>
          <button id="btn-save-targets" class="btn primary" type="button">Save category targets</button>
        </div>
      </div>
    </section>
  </div>

  <!-- ADD / EDIT TRANSACTION MODAL -->
  <div id="tx-modal-backdrop" class="modal-backdrop hidden" role="dialog" aria-modal="true">
    <div class="modal">
      <div class="modal-head">
        <h3 id="tx-modal-title">Add expense</h3>
        <button id="btn-close-modal" class="btn xs" type="button">Close</button>
      </div>
      <form id="tx-modal-form">
        <input id="m-fp" type="hidden" />
        <div class="form-grid">
          <div class="field">
            <label for="m-date">Date</label>
            <input id="m-date" class="input num" type="date" required />
          </div>
          <div class="field" id="m-bank-wrap">
            <label for="m-bank">Card</label>
            <select id="m-bank" class="select">
              <option value="td">TD Canada</option>
              <option value="bmo">BMO</option>
              <option value="rbc">RBC</option>
              <option value="aba">ABA Bank</option>
            </select>
          </div>
          <div class="field" style="grid-column: 1 / -1;">
            <label for="m-merchant">Merchant</label>
            <input id="m-merchant" class="input" type="text" placeholder="e.g. Maxi, Tim Hortons, STM" maxlength="120" required />
          </div>
          <div class="field">
            <label for="m-category">Category</label>
            <select id="m-category" class="select">
              <option value="Groceries">Groceries</option>
              <option value="Food & Dining">Food &amp; Dining</option>
              <option value="Transport">Transport</option>
              <option value="Rent & Housing">Rent &amp; Housing</option>
              <option value="Health Insurance">Health Insurance</option>
              <option value="Telecom & SIM">Telecom &amp; SIM</option>
              <option value="Flights & Travel">Flights &amp; Travel</option>
              <option value="Lodging">Lodging</option>
              <option value="Shopping">Shopping</option>
              <option value="Entertainment">Entertainment</option>
              <option value="Health">Health</option>
              <option value="Fees & ATM">Fees &amp; ATM</option>
              <option value="Other">Other</option>
            </select>
          </div>
          <div class="field" id="m-dir-wrap">
            <label for="m-direction">Type</label>
            <select id="m-direction" class="select">
              <option value="expense">Expense</option>
              <option value="refund">Refund</option>
            </select>
          </div>
          <div class="field" id="m-amt-wrap">
            <label for="m-amount">Amount</label>
            <input id="m-amount" class="input num" type="number" step="0.01" min="0.01" placeholder="12.50" required />
          </div>
          <div class="field" id="m-ccy-wrap">
            <label for="m-currency">Currency</label>
            <select id="m-currency" class="select">
              <option value="CAD">CAD</option>
              <option value="USD">USD</option>
              <option value="KHR">KHR</option>
            </select>
          </div>
          <div class="field" style="grid-column: 1 / -1;">
            <label for="m-notes">Notes</label>
            <input id="m-notes" class="input" type="text" placeholder="Optional note" maxlength="500" />
          </div>
        </div>
        <div class="modal-foot">
          <button id="btn-cancel-modal" class="btn" type="button">Cancel</button>
          <button id="btn-submit-modal" class="btn primary" type="submit">Save expense</button>
        </div>
      </form>
    </div>
  </div>

  <div id="toast" class="toast" role="status" aria-live="polite"></div>

  <script>
    const BOOT = ${bootConfig};
    const STORAGE_TOKEN_KEY = 'expense_tracker_api_token_v1';
    const STORAGE_THEME_KEY = 'expense_tracker_theme_v1';

    const state = {
      signedToken: BOOT.signedToken || null,
      apiToken: localStorage.getItem(STORAGE_TOKEN_KEY) || null,
      data: null,
      activeTab: 'overview',
      selectedMonth: 'all',
      dailyScope: 'variable',
      txFilter: 'all',
      bankFilter: 'all',
      catFilter: 'all',
      searchQuery: '',
      simCap: 1400,
      draftTargets: {},
    };

    const $ = (id) => document.getElementById(id);

    function esc(str) {
      return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }

    function fmtMoney(n, ccy, decimals = 2) {
      const val = Number(n) || 0;
      const sign = val < 0 ? '-' : '';
      const abs = Math.abs(val).toLocaleString('en-US', {
        minimumFractionDigits: decimals,
        maximumFractionDigits: decimals,
      });
      return ccy ? sign + '$' + abs + ' ' + ccy : sign + '$' + abs;
    }

    function showToast(msg, isError = false) {
      const el = $('toast');
      el.textContent = msg;
      el.className = 'toast show' + (isError ? ' err' : '');
      clearTimeout(showToast._t);
      showToast._t = setTimeout(() => { el.className = 'toast'; }, 2800);
    }

    function applyTheme(theme) {
      document.documentElement.setAttribute('data-theme', theme);
      localStorage.setItem(STORAGE_THEME_KEY, theme);
      const btn = $('btn-theme');
      if (btn) btn.textContent = theme === 'dark' ? 'Light mode' : 'Dark mode';
    }

    function initTheme() {
      const saved = localStorage.getItem(STORAGE_THEME_KEY);
      if (saved === 'dark' || saved === 'light') {
        applyTheme(saved);
      } else {
        const prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
        applyTheme(prefersDark ? 'dark' : 'light');
      }
    }

    function authHeaders(extra = {}) {
      const h = { ...extra };
      if (state.signedToken) {
        h['x-dashboard-token'] = state.signedToken;
      } else if (state.apiToken) {
        h['Authorization'] = 'Bearer ' + state.apiToken;
      }
      return h;
    }

    async function api(path, options = {}) {
      const res = await fetch(path, {
        ...options,
        headers: authHeaders(options.headers || {}),
      });
      if (res.status === 401) {
        state.signedToken = null;
        if (!options._keepToken) {
          localStorage.removeItem(STORAGE_TOKEN_KEY);
          state.apiToken = null;
        }
        showGate('Session expired or invalid token. Paste API_AUTH_TOKEN or run /dashboard in Telegram.');
        throw new Error('Unauthorized');
      }
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(body.error || 'Request failed (' + res.status + ')');
      }
      return body;
    }

    function showGate(errMsg) {
      $('app').classList.add('hidden');
      $('gate').classList.remove('hidden');
      const errEl = $('gate-error');
      if (errMsg) {
        errEl.textContent = errMsg;
        errEl.classList.remove('hidden');
      } else {
        errEl.classList.add('hidden');
      }
    }

    function showApp() {
      $('gate').classList.add('hidden');
      $('app').classList.remove('hidden');
      if (state.apiToken) {
        $('btn-lock').classList.remove('hidden');
      } else {
        $('btn-lock').classList.add('hidden');
      }
    }

    function activeCurrency() {
      return state.data?.budget?.config?.currency === 'USD' ? 'USD' : 'CAD';
    }

    function txAmountInBudgetCcy(tx) {
      return activeCurrency() === 'USD' ? Number(tx.amountUsd) : Number(tx.amountCad);
    }

    function txBucket(tx, fixedBills) {
      if (tx.isFixedOverride) return 'recurring_fixed';
      if (['Rent & Housing', 'Health Insurance', 'Telecom & SIM'].includes(tx.category)) return 'recurring_fixed';
      const hasTransitBill = fixedBills.some((b) => /\\b(transport|transit|stm|opus|metro|bus|pass)\\b/i.test(b.name));
      if (hasTransitBill && tx.category === 'Transport' && /\\b(stm|opus|exo|ttc|presto|compass|transit\\s*pass|monthly\\s*pass)\\b/i.test(tx.merchant)) {
        return 'recurring_fixed';
      }
      const mLower = (tx.merchant || '').toLowerCase();
      for (const b of fixedBills) {
        const tok = (b.name || '').trim().toLowerCase();
        if (tok.length >= 3 && mLower.includes(tok)) return 'recurring_fixed';
      }
      if (['Flights & Travel', 'Lodging'].includes(tx.category)) return 'one_off_lumpy';
      return 'variable';
    }

    function computeRemainingMonthsAndDays(asOfDate, endDate) {
      if (!endDate || asOfDate >= endDate) return { daysLeft: 0, fixedMonths: 0, varMonths: 0 };
      const start = new Date(asOfDate + 'T00:00:00Z');
      const end = new Date(endDate + 'T00:00:00Z');
      const daysLeft = Math.max(1, Math.round((end - start) / 86400000) + 1);
      // Count current month (if 1st or unspent) + upcoming 1sts up to endDate
      let fixedMonths = 1;
      let y = start.getUTCFullYear();
      let m = start.getUTCMonth() + 1;
      if (m > 11) { m = 0; y += 1; }
      while (true) {
        const first = new Date(Date.UTC(y, m, 1));
        if (first > end) break;
        fixedMonths += 1;
        m += 1;
        if (m > 11) { m = 0; y += 1; }
      }
      return { daysLeft, fixedMonths, varMonths: Math.max(0.5, daysLeft / 30.18) };
    }

    async function loadState() {
      const data = await api('/api/dashboard/state');
      state.data = data;
      const cfg = data.budget.config;
      if (cfg.monthlyLimit && cfg.monthlyLimit > 0) {
        state.simCap = Math.round(cfg.monthlyLimit);
      }
      state.draftTargets = { ...(data.budget.categoryTargets || {}) };
      showApp();
      renderAll();
    }

    function renderAll() {
      if (!state.data) return;
      renderHeaderAndHero();
      renderMonthSelector();
      renderBlueprint();
      renderDailyChart();
      renderCategoryBars();
      renderSimulator();
      renderBigExpenses();
      renderRecentTriage();
      renderTransactionsTable();
      renderBudgetTab();
    }

    function renderHeaderAndHero() {
      const { sheetTitle, budget, asOfDate, transactions } = state.data;
      const cfg = budget.config;
      const forecast = budget.forecast;
      const ccy = activeCurrency();
      const total = forecast.total;

      $('sheet-heading').textContent = sheetTitle || 'Montreal Expense Ledger';
      $('stay-range').textContent =
        cfg.startDate && cfg.endDate
          ? cfg.startDate + ' to ' + cfg.endDate + ' (as of ' + asOfDate + ')'
          : 'As of ' + asOfDate;

      const countedTxs = transactions.filter((t) => !t.isExcluded);
      const ignoredCount = transactions.length - countedTxs.length;
      $('tab-tx-count').textContent = String(transactions.length);

      const spent = total ? total.actualSpent : countedTxs.reduce((s, t) => s + txAmountInBudgetCcy(t), 0);
      const limit = total ? total.limit : (cfg.totalLimit || 0);
      const remaining = limit > 0 ? limit - spent : 0;

      $('hero-label').textContent = limit > 0 ? 'Remaining cash of ' + fmtMoney(limit, ccy, 0) : 'Total counted spend';
      $('hero-remaining').textContent = limit > 0 ? fmtMoney(remaining, ccy) : fmtMoney(spent, ccy);
      $('hero-sub').textContent =
        'Spent ' + fmtMoney(spent, ccy) + ' across ' + countedTxs.length + ' counted entries' +
        (ignoredCount > 0 ? ' (' + ignoredCount + ' ignored)' : '') +
        (total ? ' / ' + total.daysRemaining + ' days remaining' : '');

      if (total) {
        $('hero-safe-daily').textContent = fmtMoney(total.safeDailyVariable) + '/day';
        $('hero-var-pace').textContent = fmtMoney(total.dailyVariableBurnRate) + '/day';
        $('hero-buffer').textContent =
          (total.projectedDelta >= 0 ? '+' : '') + fmtMoney(total.projectedDelta, undefined, 0);

        const vEl = $('hero-verdict');
        const map = {
          ON_TRACK: ['On track', 'ok'],
          TIGHT: ['Tight', 'tight'],
          AT_RISK: ['At risk', 'risk'],
          OVER_BUDGET: ['Over budget', 'risk'],
        };
        const [txt, cls] = map[total.verdict] || ['On track', 'ok'];
        vEl.textContent = txt;
        vEl.className = 'verdict ' + cls;
      } else {
        $('hero-safe-daily').textContent = 'Set budget';
        $('hero-var-pace').textContent = 'Set dates';
        $('hero-buffer').textContent = '--';
      }

      updateRunwayAllocationBar();
    }

    function updateRunwayAllocationBar() {
      const cfg = state.data.budget.config;
      const total = state.data.budget.forecast.total;
      const ccy = activeCurrency();
      const limit = total ? total.limit : (cfg.totalLimit || 12700);
      const spent = total ? total.actualSpent : 0;
      const reservedFixed = total ? total.reservedRemainingFixed : 0;
      const fixedMo = cfg.fixedBills.reduce((s, b) => s + b.amount, 0);
      const varMo = Math.max(0, state.simCap - fixedMo);
      const daysLeft = total ? Math.max(0, total.daysRemaining + 1) : 166;
      const plannedVar = Math.round(varMo * (daysLeft / 30.18));
      const buffer = Math.max(0, limit - spent - reservedFixed - plannedVar);
      const denom = Math.max(1, spent + reservedFixed + plannedVar + buffer);

      const segs = [
        { label: 'Spent', val: spent, color: 'var(--bar-spent)' },
        { label: 'Remaining fixed', val: reservedFixed, color: 'var(--bar-fixed)' },
        { label: 'Planned variable', val: plannedVar, color: 'var(--bar-var)' },
        { label: 'Safety buffer', val: buffer, color: 'var(--bar-buffer)' },
      ];

      $('alloc-track').innerHTML = segs
        .filter((s) => s.val > 0)
        .map((s) => '<div class="alloc-seg" style="width:' + ((s.val / denom) * 100).toFixed(2) + '%;background:' + s.color + '"></div>')
        .join('');

      $('alloc-legend').innerHTML = segs
        .map(
          (s) =>
            '<span class="alloc-leg-item"><span class="swatch" style="background:' +
            s.color +
            '"></span>' +
            esc(s.label) +
            ' <strong>' +
            fmtMoney(s.val, ccy, 0) +
            '</strong></span>',
        )
        .join('');
    }

    function renderMonthSelector() {
      const sel = $('overview-month');
      const months = new Set();
      for (const tx of state.data.transactions) {
        if (tx.date && tx.date.length >= 7) months.add(tx.date.slice(0, 7));
      }
      if (state.data.asOfDate) months.add(state.data.asOfDate.slice(0, 7));
      const sorted = [...months].sort().reverse();

      const prev = state.selectedMonth;
      sel.innerHTML =
        '<option value="all">Full stay</option>' +
        sorted.map((m) => '<option value="' + esc(m) + '">' + esc(m) + '</option>').join('');
      if (prev === 'all' || sorted.includes(prev)) {
        sel.value = prev;
      } else {
        state.selectedMonth = 'all';
        sel.value = 'all';
      }
    }

    function filteredCountedForOverview() {
      return state.data.transactions.filter((tx) => {
        if (tx.isExcluded) return false;
        if (state.selectedMonth !== 'all' && !tx.date.startsWith(state.selectedMonth)) return false;
        return true;
      });
    }

    function renderBlueprint() {
      const cfg = state.data.budget.config;
      const targets = state.data.budget.categoryTargets || {};
      const ccy = activeCurrency();
      const txs = filteredCountedForOverview();

      const byCat = {};
      for (const tx of txs) {
        byCat[tx.category] = (byCat[tx.category] || 0) + txAmountInBudgetCcy(tx);
      }

      const billToCategory = (name) => {
        const l = name.toLowerCase();
        if (l.includes('rent') || l.includes('hous')) return 'Rent & Housing';
        if (l.includes('trans') || l.includes('stm') || l.includes('opus')) return 'Transport';
        if (l.includes('sim') || l.includes('fizz') || l.includes('phone')) return 'Telecom & SIM';
        if (l.includes('insur') || l.includes('health')) return 'Health Insurance';
        return name;
      };

      const fixedSum = cfg.fixedBills.reduce((s, b) => s + b.amount, 0);
      const grocTarget = Number(targets['Groceries'] ?? 360);
      const floorSum = fixedSum + grocTarget;

      const flexEntries = Object.entries(targets).filter(([k]) => k !== 'Groceries');
      const flexSum = flexEntries.reduce((s, [, v]) => s + Number(v || 0), 0);

      const renderRow = (name, actual, target, tagText, colorVar) => {
        const pct = target > 0 ? Math.min(100, Math.max(0, (Math.max(0, actual) / target) * 100)) : 0;
        const over = target > 0 && actual > target;
        const fillColor = over ? 'var(--red)' : colorVar;
        return (
          '<div class="bp-row">' +
          '<div class="bp-name">' +
          esc(name) +
          (tagText ? ' <span class="chip">' + esc(tagText) + '</span>' : '') +
          '</div>' +
          '<div class="bp-track"><div class="bp-fill" style="width:' + pct.toFixed(1) + '%;background:' + fillColor + '"></div></div>' +
          '<div class="bp-amt num"><strong>' + fmtMoney(actual, undefined, 0) + '</strong> / ' + fmtMoney(target, undefined, 0) + '</div>' +
          '</div>'
        );
      };

      let html =
        '<div class="group-label"><span>Must-pay monthly floor</span><span class="num">' +
        fmtMoney(floorSum, ccy, 0) +
        '/mo</span></div><div class="bp-rows">';

      for (const b of cfg.fixedBills) {
        const cat = billToCategory(b.name);
        html += renderRow(b.name, byCat[cat] || 0, b.amount, 'Fixed', 'var(--bar-fixed)');
      }
      html += renderRow('Groceries', byCat['Groceries'] || 0, grocTarget, 'Core', 'var(--bar-var)');
      html += '</div>';

      html +=
        '<div class="group-label"><span>Flexible monthly budget</span><span class="num">' +
        fmtMoney(flexSum, ccy, 0) +
        '/mo</span></div><div class="bp-rows">';

      for (const [cat, target] of flexEntries) {
        html += renderRow(cat, byCat[cat] || 0, Number(target || 0), '', 'var(--accent)');
      }
      html += '</div>';

      $('blueprint-body').innerHTML = html;
    }

    function renderDailyChart() {
      const cfg = state.data.budget.config;
      const total = state.data.budget.forecast.total;
      const ccy = activeCurrency();
      const txs = filteredCountedForOverview();

      // Group daily spending; "variable" hides fixed bills & flights so everyday burn is readable
      const byDate = new Map();
      let excludedFromChart = 0;
      for (const tx of txs) {
        const bucket = txBucket(tx, cfg.fixedBills);
        if (bucket === 'one_off_lumpy' || (state.dailyScope === 'variable' && bucket === 'recurring_fixed')) {
          excludedFromChart += 1;
          continue;
        }
        byDate.set(tx.date, (byDate.get(tx.date) || 0) + txAmountInBudgetCcy(tx));
      }

      const entries = [...byDate.entries()].sort((a, b) => a[0].localeCompare(b[0]));
      const safeDaily = total ? total.safeDailyVariable : 25;

      $('daily-chart-meta').textContent =
        entries.length + ' days' + (excludedFromChart > 0 ? ' (' + excludedFromChart + ' fixed/flight hidden)' : '');

      if (entries.length === 0) {
        $('daily-chart').innerHTML = '<div class="panel-hint">No daily expenses in this period yet.</div>';
        return;
      }

      const W = 580;
      const H = 196;
      const padL = 44;
      const padR = 14;
      const padT = 16;
      const padB = 34;
      const plotW = W - padL - padR;
      const plotH = H - padT - padB;
      const maxVal = Math.max(safeDaily * 1.25, ...entries.map(([, v]) => Math.max(0, v)), 10);
      const step = plotW / entries.length;
      const barW = Math.min(34, Math.max(10, step * 0.58));

      const yFor = (val) => padT + plotH - (Math.max(0, val) / maxVal) * plotH;
      const safeY = yFor(safeDaily);

      let svg = '<svg class="chart-svg" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="Daily spending bars">';
      // Horizontal grid lines
      for (let i = 0; i <= 3; i += 1) {
        const val = (maxVal / 3) * i;
        const y = yFor(val);
        svg += '<line x1="' + padL + '" y1="' + y.toFixed(1) + '" x2="' + (W - padR) + '" y2="' + y.toFixed(1) + '" stroke="var(--border)" stroke-width="1" />';
        svg += '<text x="' + (padL - 6) + '" y="' + (y + 4).toFixed(1) + '" text-anchor="end" fill="var(--muted)" font-size="10.5">$' + Math.round(val) + '</text>';
      }

      // Safe daily threshold line
      svg +=
        '<line x1="' + padL + '" y1="' + safeY.toFixed(1) + '" x2="' + (W - padR) + '" y2="' + safeY.toFixed(1) + '" stroke="var(--green)" stroke-width="1.5" stroke-dasharray="4 4" />';
      svg +=
        '<text x="' + (W - padR) + '" y="' + Math.max(12, safeY - 5).toFixed(1) + '" text-anchor="end" fill="var(--green)" font-size="10.5" font-weight="600">Safe ' + fmtMoney(safeDaily, undefined, 0) + '/d</text>';

      entries.forEach(([date, val], idx) => {
        const cx = padL + step * idx + step / 2;
        const x = cx - barW / 2;
        const clamped = Math.max(0, val);
        const y = yFor(clamped);
        const h = Math.max(2, padT + plotH - y);
        const color = clamped > safeDaily * 2 ? 'var(--bar-fixed)' : clamped > safeDaily ? 'var(--bar-var)' : 'var(--accent)';
        svg +=
          '<rect x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '" width="' + barW.toFixed(1) + '" height="' + h.toFixed(1) + '" rx="4" fill="' + color + '">' +
          '<title>' + esc(date) + ': ' + fmtMoney(val, ccy) + '</title></rect>';
        if (entries.length <= 14 || idx % Math.ceil(entries.length / 10) === 0) {
          svg += '<text x="' + cx.toFixed(1) + '" y="' + (H - 12) + '" text-anchor="middle" fill="var(--muted)" font-size="10.5">' + esc(date.slice(5)) + '</text>';
        }
      });

      svg += '</svg>';
      $('daily-chart').innerHTML = svg;
    }

    function renderCategoryBars() {
      const ccy = activeCurrency();
      const txs = filteredCountedForOverview();
      const sums = new Map();
      for (const tx of txs) {
        sums.set(tx.category, (sums.get(tx.category) || 0) + txAmountInBudgetCcy(tx));
      }
      const rows = [...sums.entries()].sort((a, b) => b[1] - a[1]);
      if (rows.length === 0) {
        $('category-bars').innerHTML = '<div class="panel-hint">No counted transactions in this view.</div>';
        return;
      }
      const maxVal = Math.max(...rows.map(([, v]) => Math.abs(v)), 1);
      $('category-bars').innerHTML = rows
        .map(([cat, amt]) => {
          const w = Math.max(3, (Math.abs(amt) / maxVal) * 100);
          return (
            '<div class="cat-row" data-jump-cat="' + esc(cat) + '">' +
            '<div class="cat-label">' + esc(cat) + '</div>' +
            '<div class="bp-track"><div class="bp-fill" style="width:' + w.toFixed(1) + '%;background:var(--accent)"></div></div>' +
            '<div class="cat-val num">' + fmtMoney(amt, ccy, 0) + '</div>' +
            '</div>'
          );
        })
        .join('');

      document.querySelectorAll('[data-jump-cat]').forEach((el) => {
        el.addEventListener('click', () => {
          state.catFilter = el.getAttribute('data-jump-cat') || 'all';
          $('filter-category').value = state.catFilter;
          switchTab('transactions');
          renderTransactionsTable();
        });
      });
    }

    function renderSimulator() {
      const cfg = state.data.budget.config;
      const total = state.data.budget.forecast.total;
      const ccy = activeCurrency();
      const fixedMo = cfg.fixedBills.reduce((s, b) => s + b.amount, 0);
      const limit = total ? total.limit : (cfg.totalLimit || 12700);
      const spent = total ? total.actualSpent : 0;
      const reservedFixed = total ? total.reservedRemainingFixed : fixedMo * 6;
      const daysLeft = total ? Math.max(1, total.daysRemaining + 1) : 166;
      const varMonths = daysLeft / 30.18;

      const slider = $('sim-slider');
      slider.value = String(state.simCap);
      const varMo = Math.max(0, state.simCap - fixedMo);
      const plannedVar = varMo * varMonths;
      const dailyVar = plannedVar / daysLeft;
      const projectedTotal = spent + reservedFixed + plannedVar;
      const endingBuffer = limit - projectedTotal;

      $('sim-cap-label').textContent = fmtMoney(state.simCap, ccy, 0);
      $('sim-fixed').textContent = fmtMoney(fixedMo, undefined, 0) + '/mo';
      $('sim-daily').textContent = fmtMoney(dailyVar) + '/day';
      $('sim-total').textContent = fmtMoney(projectedTotal, undefined, 0);
      const bufEl = $('sim-buffer');
      bufEl.textContent = (endingBuffer >= 0 ? '+' : '') + fmtMoney(endingBuffer, undefined, 0);
      bufEl.style.color = endingBuffer >= 0 ? 'var(--green)' : 'var(--red)';

      document.querySelectorAll('.preset-btn').forEach((btn) => {
        btn.classList.toggle('active', Number(btn.getAttribute('data-preset')) === state.simCap);
      });

      updateRunwayAllocationBar();
    }

    function renderBigExpenses() {
      const cfg = state.data.budget.config;
      const ccy = activeCurrency();
      const counted = state.data.transactions.filter((t) => !t.isExcluded && t.direction === 'expense');
      const netTotal = state.data.transactions
        .filter((t) => !t.isExcluded)
        .reduce((s, t) => s + txAmountInBudgetCcy(t), 0);

      const top = [...counted].sort((a, b) => txAmountInBudgetCcy(b) - txAmountInBudgetCcy(a)).slice(0, 5);
      const topSum = top.reduce((s, t) => s + txAmountInBudgetCcy(t), 0);
      const topShare = netTotal > 0 ? ((topSum / netTotal) * 100).toFixed(1) : '0';
      $('big-exp-meta').textContent = 'Top 5 = ' + topShare + '% of spend';

      if (top.length === 0) {
        $('big-expenses').innerHTML = '<div class="panel-hint">No expenses logged yet.</div>';
        return;
      }

      $('big-expenses').innerHTML = top
        .map((tx) => {
          const amt = txAmountInBudgetCcy(tx);
          const share = netTotal > 0 ? ((amt / netTotal) * 100).toFixed(1) + '%' : '';
          const bucket = txBucket(tx, cfg.fixedBills);
          const bTag =
            bucket === 'one_off_lumpy'
              ? '<span class="chip blue">One-off</span>'
              : bucket === 'recurring_fixed'
                ? '<span class="chip green">Fixed</span>'
                : '<span class="chip amber">Variable</span>';
          return (
            '<div class="compact-item">' +
            '<div class="compact-main">' +
            '<div class="compact-title">' + esc(tx.merchant) + '</div>' +
            '<div class="compact-meta">' + esc(tx.date) + ' / ' + esc(tx.category) + ' ' + bTag + '</div>' +
            '</div>' +
            '<div class="compact-right">' +
            '<div class="compact-amt num">' + fmtMoney(amt, ccy) + '<div class="compact-meta">' + share + '</div></div>' +
            '</div></div>'
          );
        })
        .join('');
    }

    function renderRecentTriage() {
      const ccy = activeCurrency();
      const recent = state.data.transactions.slice(0, 5);
      if (recent.length === 0) {
        $('recent-triage').innerHTML = '<div class="panel-hint">No transactions logged yet.</div>';
        return;
      }
      $('recent-triage').innerHTML = recent
        .map((tx) => {
          const amt = txAmountInBudgetCcy(tx);
          const ignored = Boolean(tx.isExcluded);
          return (
            '<div class="compact-item' + (ignored ? ' ignored' : '') + '">' +
            '<div class="compact-main">' +
            '<div class="compact-title">' + esc(tx.merchant) + '</div>' +
            '<div class="compact-meta">' + esc(tx.date) + ' / ' + esc(tx.bank.toUpperCase()) + ' / ' + esc(tx.category) + '</div>' +
            '</div>' +
            '<div class="compact-right">' +
            '<span class="compact-amt num">' + fmtMoney(amt, ccy) + '</span>' +
            '<button class="toggle-pill ' + (ignored ? 'ignored' : 'counted') + '" data-toggle-excl="' + esc(tx.fingerprint) + '" type="button">' +
            (ignored ? 'Ignored' : 'Counted') +
            '</button></div></div>'
          );
        })
        .join('');

      bindTransactionActionButtons($('recent-triage'));
    }

    function renderTransactionsTable() {
      const txs = state.data.transactions;

      // Populate category dropdown
      const catSel = $('filter-category');
      const cats = [...new Set(txs.map((t) => t.category))].sort();
      const curCat = state.catFilter;
      catSel.innerHTML =
        '<option value="all">All categories</option>' +
        cats.map((c) => '<option value="' + esc(c) + '">' + esc(c) + '</option>').join('');
      catSel.value = cats.includes(curCat) ? curCat : 'all';

      const q = state.searchQuery.trim().toLowerCase();
      const filtered = txs.filter((tx) => {
        if (state.txFilter === 'counted' && tx.isExcluded) return false;
        if (state.txFilter === 'ignored' && !tx.isExcluded) return false;
        if (state.txFilter === 'fixed' && !tx.isFixedOverride && txBucket(tx, state.data.budget.config.fixedBills) !== 'recurring_fixed') return false;
        if (state.bankFilter !== 'all' && tx.bank !== state.bankFilter) return false;
        if (state.catFilter !== 'all' && tx.category !== state.catFilter) return false;
        if (q) {
          const hay = (tx.merchant + ' ' + tx.category + ' ' + (tx.notes || '') + ' ' + tx.date).toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });

      const countedInView = filtered.filter((t) => !t.isExcluded);
      const sumCad = countedInView.reduce((s, t) => s + Number(t.amountCad), 0);
      const sumUsd = countedInView.reduce((s, t) => s + Number(t.amountUsd), 0);
      $('tx-table-summary').textContent =
        'Showing ' + filtered.length + ' of ' + txs.length + ' rows / Counted total: ' +
        fmtMoney(sumCad, 'CAD') + ' (' + fmtMoney(sumUsd, 'USD') + ')';

      if (filtered.length === 0) {
        $('tx-tbody').innerHTML =
          '<tr><td colspan="8" style="text-align:center;color:var(--muted);padding:24px;">No transactions match these filters.</td></tr>';
        return;
      }

      $('tx-tbody').innerHTML = filtered
        .map((tx) => {
          const ignored = Boolean(tx.isExcluded);
          const fixed = Boolean(tx.isFixedOverride);
          const sign = tx.direction === 'refund' ? '-' : '';
          return (
            '<tr class="' + (ignored ? 'ignored-row' : '') + '">' +
            '<td class="num" style="white-space:nowrap;">' + esc(tx.date) + '</td>' +
            '<td><div class="tx-merchant">' + esc(tx.merchant) + '</div>' +
            (tx.notes ? '<div class="tx-note" title="' + esc(tx.notes) + '">' + esc(tx.notes) + '</div>' : '') +
            '</td>' +
            '<td><span class="chip">' + esc(tx.bank.toUpperCase()) + '</span></td>' +
            '<td>' + esc(tx.category) + '</td>' +
            '<td class="right num amt-cell" style="white-space:nowrap;">' + sign + Number(tx.originalAmount).toFixed(2) + ' ' + esc(tx.originalCurrency) + '</td>' +
            '<td class="right num amt-cell" style="white-space:nowrap;">' + fmtMoney(tx.amountCad) + '</td>' +
            '<td class="right num amt-cell" style="white-space:nowrap;">' + fmtMoney(tx.amountUsd) + '</td>' +
            '<td class="right"><div class="row-actions">' +
            '<button class="toggle-pill ' + (ignored ? 'ignored' : 'counted') + '" data-toggle-excl="' + esc(tx.fingerprint) + '" type="button" title="Toggle whether this transaction counts in totals and Google Sheets">' +
            (ignored ? 'Ignored' : 'Counted') + '</button>' +
            '<button class="toggle-pill ' + (fixed ? 'fixed-on' : 'fixed-off') + '" data-toggle-fix="' + esc(tx.fingerprint) + '" type="button" title="Toggle fixed bill override">' +
            (fixed ? 'Fixed' : 'Var') + '</button>' +
            '<button class="btn xs" data-edit-tx="' + esc(tx.fingerprint) + '" type="button">Edit</button>' +
            '<button class="btn xs danger" data-del-tx="' + esc(tx.fingerprint) + '" type="button">Delete</button>' +
            '</div></td></tr>'
          );
        })
        .join('');

      bindTransactionActionButtons($('tx-tbody'));
    }

    function bindTransactionActionButtons(container) {
      container.querySelectorAll('[data-toggle-excl]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const fp = btn.getAttribute('data-toggle-excl');
          const tx = state.data.transactions.find((t) => t.fingerprint === fp);
          if (!tx) return;
          btn.disabled = true;
          try {
            const nextExcluded = !tx.isExcluded;
            await api('/api/dashboard/transactions/' + encodeURIComponent(fp), {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ isExcluded: nextExcluded }),
            });
            showToast(nextExcluded ? 'Ignored duplicate and updated Sheet' : 'Restored to counted transactions');
            await loadState();
          } catch (err) {
            showToast(err.message, true);
            btn.disabled = false;
          }
        });
      });

      container.querySelectorAll('[data-toggle-fix]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const fp = btn.getAttribute('data-toggle-fix');
          const tx = state.data.transactions.find((t) => t.fingerprint === fp);
          if (!tx) return;
          btn.disabled = true;
          try {
            const nextFixed = !tx.isFixedOverride;
            await api('/api/dashboard/transactions/' + encodeURIComponent(fp), {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ isFixedOverride: nextFixed }),
            });
            showToast(nextFixed ? 'Marked as fixed bill' : 'Marked as variable');
            await loadState();
          } catch (err) {
            showToast(err.message, true);
            btn.disabled = false;
          }
        });
      });

      container.querySelectorAll('[data-edit-tx]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const fp = btn.getAttribute('data-edit-tx');
          const tx = state.data.transactions.find((t) => t.fingerprint === fp);
          if (tx) openTxModal(tx);
        });
      });

      container.querySelectorAll('[data-del-tx]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const fp = btn.getAttribute('data-del-tx');
          const tx = state.data.transactions.find((t) => t.fingerprint === fp);
          if (!tx) return;
          if (!confirm('Permanently delete "' + tx.merchant + '" (' + tx.date + ')? Tip: Use Ignored instead to prevent duplicate re-imports.')) {
            return;
          }
          btn.disabled = true;
          try {
            await api('/api/dashboard/transactions/' + encodeURIComponent(fp), { method: 'DELETE' });
            showToast('Deleted transaction');
            await loadState();
          } catch (err) {
            showToast(err.message, true);
            btn.disabled = false;
          }
        });
      });
    }

    function renderBudgetTab() {
      const cfg = state.data.budget.config;
      const ccy = activeCurrency();
      $('cfg-currency').value = cfg.currency;
      $('cfg-total').value = cfg.totalLimit ?? '';
      $('cfg-monthly').value = cfg.monthlyLimit ?? '';
      $('cfg-start').value = cfg.startDate ?? '';
      $('cfg-end').value = cfg.endDate ?? '';

      const fixedSum = cfg.fixedBills.reduce((s, b) => s + b.amount, 0);
      $('fixed-sum-label').textContent = fmtMoney(fixedSum, ccy) + '/mo';

      if (cfg.fixedBills.length === 0) {
        $('fixed-bills-list').innerHTML = '<div class="panel-hint">No fixed monthly bills set yet.</div>';
      } else {
        $('fixed-bills-list').innerHTML = cfg.fixedBills
          .map(
            (b) =>
              '<div class="bill-item">' +
              '<div><strong>' + esc(b.name) + '</strong></div>' +
              '<div style="display:flex;align-items:center;gap:10px;">' +
              '<span class="num" style="font-weight:650;">' + fmtMoney(b.amount, ccy) + '/mo</span>' +
              '<button class="btn xs danger" data-remove-bill="' + esc(b.name) + '" type="button">Remove</button>' +
              '</div></div>',
          )
          .join('');
      }

      document.querySelectorAll('[data-remove-bill]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const name = btn.getAttribute('data-remove-bill');
          const nextBills = cfg.fixedBills.filter((b) => b.name !== name);
          try {
            await api('/api/dashboard/budget', {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ fixedBills: nextBills }),
            });
            showToast('Removed ' + name);
            await loadState();
          } catch (err) {
            showToast(err.message, true);
          }
        });
      });

      renderCategoryTargetsEditor();
    }

    function renderCategoryTargetsEditor() {
      const ccy = activeCurrency();
      const entries = Object.entries(state.draftTargets);
      const sum = entries.reduce((s, [, v]) => s + (Number(v) || 0), 0);
      $('var-targets-sum').textContent = 'Total variable targets: ' + fmtMoney(sum, ccy, 0) + '/mo';

      $('cat-targets-list').innerHTML = entries
        .map(
          ([cat, val]) =>
            '<div class="field">' +
            '<label>' + esc(cat) + '</label>' +
            '<div style="display:flex;gap:6px;">' +
            '<input class="input num" type="number" step="5" min="0" data-target-input="' + esc(cat) + '" value="' + Number(val) + '" />' +
            '<button class="btn xs danger" type="button" data-del-target="' + esc(cat) + '">Remove</button>' +
            '</div></div>',
        )
        .join('');

      document.querySelectorAll('[data-target-input]').forEach((inp) => {
        inp.addEventListener('input', () => {
          const cat = inp.getAttribute('data-target-input');
          state.draftTargets[cat] = Math.max(0, Number(inp.value) || 0);
          const nextSum = Object.values(state.draftTargets).reduce((s, v) => s + (Number(v) || 0), 0);
          $('var-targets-sum').textContent = 'Total variable targets: ' + fmtMoney(nextSum, ccy, 0) + '/mo';
        });
      });

      document.querySelectorAll('[data-del-target]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const cat = btn.getAttribute('data-del-target');
          delete state.draftTargets[cat];
          renderCategoryTargetsEditor();
        });
      });
    }

    function openTxModal(existingTx) {
      const isEdit = Boolean(existingTx);
      $('tx-modal-title').textContent = isEdit ? 'Edit transaction' : 'Add expense';
      $('btn-submit-modal').textContent = isEdit ? 'Save changes' : 'Save expense';
      $('m-fp').value = isEdit ? existingTx.fingerprint : '';
      $('m-date').value = isEdit ? existingTx.date : (state.data?.asOfDate || new Date().toISOString().slice(0, 10));
      $('m-merchant').value = isEdit ? existingTx.merchant : '';
      $('m-category').value = isEdit ? existingTx.category : 'Groceries';
      $('m-notes').value = isEdit ? (existingTx.notes || '') : '';

      ['m-bank-wrap', 'm-dir-wrap', 'm-amt-wrap', 'm-ccy-wrap'].forEach((id) => {
        $(id).classList.toggle('hidden', isEdit);
      });
      $('m-amount').required = !isEdit;
      if (!isEdit) {
        $('m-amount').value = '';
        $('m-bank').value = 'td';
        $('m-currency').value = activeCurrency();
        $('m-direction').value = 'expense';
      }

      $('tx-modal-backdrop').classList.remove('hidden');
      $('m-merchant').focus();
    }

    function closeTxModal() {
      $('tx-modal-backdrop').classList.add('hidden');
    }

    function switchTab(tab) {
      state.activeTab = tab;
      document.querySelectorAll('.tab-btn').forEach((btn) => {
        const active = btn.getAttribute('data-tab') === tab;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-selected', active ? 'true' : 'false');
      });
      $('tab-overview').classList.toggle('hidden', tab !== 'overview');
      $('tab-transactions').classList.toggle('hidden', tab !== 'transactions');
      $('tab-budget').classList.toggle('hidden', tab !== 'budget');
    }

    // Event bindings
    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.getAttribute('data-tab')));
    });

    $('btn-see-all-tx').addEventListener('click', () => switchTab('transactions'));
    $('btn-theme').addEventListener('click', () => {
      const cur = document.documentElement.getAttribute('data-theme');
      applyTheme(cur === 'dark' ? 'light' : 'dark');
    });

    $('btn-lock').addEventListener('click', () => {
      localStorage.removeItem(STORAGE_TOKEN_KEY);
      state.apiToken = null;
      state.signedToken = null;
      showGate();
    });

    $('gate-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const val = ($('gate-token').value || '').trim();
      if (!val) return;
      state.apiToken = val;
      state.signedToken = null;
      try {
        await loadState();
        localStorage.setItem(STORAGE_TOKEN_KEY, val);
        $('gate-token').value = '';
      } catch {
        state.apiToken = null;
        showGate('Invalid API auth token.');
      }
    });

    $('overview-month').addEventListener('change', (e) => {
      state.selectedMonth = e.target.value;
      renderBlueprint();
      renderDailyChart();
      renderCategoryBars();
    });

    $('daily-scope').addEventListener('change', (e) => {
      state.dailyScope = e.target.value;
      renderDailyChart();
    });

    $('sim-slider').addEventListener('input', (e) => {
      state.simCap = Number(e.target.value);
      renderSimulator();
    });

    document.querySelectorAll('.preset-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.simCap = Number(btn.getAttribute('data-preset'));
        renderSimulator();
      });
    });

    $('btn-apply-sim').addEventListener('click', async () => {
      try {
        await api('/api/dashboard/budget', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ monthlyLimit: state.simCap }),
        });
        showToast('Saved monthly limit: ' + fmtMoney(state.simCap, activeCurrency(), 0));
        await loadState();
      } catch (err) {
        showToast(err.message, true);
      }
    });

    $('btn-sync').addEventListener('click', async () => {
      const btn = $('btn-sync');
      btn.disabled = true;
      btn.textContent = 'Syncing...';
      try {
        const res = await api('/api/dashboard/sync', { method: 'POST' });
        const parts = [];
        if (res.outbox?.flushedCount) parts.push('flushed ' + res.outbox.flushedCount);
        if (res.mirror?.deletedCount) parts.push('removed ' + res.mirror.deletedCount);
        if (res.mirror?.updatedCount) parts.push('updated ' + res.mirror.updatedCount);
        showToast(parts.length > 0 ? 'Synced Sheet: ' + parts.join(', ') : 'Google Sheet is up to date');
        await loadState();
      } catch (err) {
        showToast(err.message, true);
      } finally {
        btn.disabled = false;
        btn.textContent = 'Sync Sheet';
      }
    });

    $('btn-add').addEventListener('click', () => openTxModal(null));
    $('btn-close-modal').addEventListener('click', closeTxModal);
    $('btn-cancel-modal').addEventListener('click', closeTxModal);
    $('tx-modal-backdrop').addEventListener('click', (e) => {
      if (e.target === $('tx-modal-backdrop')) closeTxModal();
    });

    $('tx-modal-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const fp = $('m-fp').value.trim();
      const submitBtn = $('btn-submit-modal');
      submitBtn.disabled = true;
      try {
        if (fp) {
          await api('/api/dashboard/transactions/' + encodeURIComponent(fp), {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              date: $('m-date').value,
              merchant: $('m-merchant').value.trim(),
              category: $('m-category').value,
              notes: $('m-notes').value.trim() || null,
            }),
          });
          showToast('Saved changes');
        } else {
          await api('/api/dashboard/transactions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              date: $('m-date').value,
              bank: $('m-bank').value,
              merchant: $('m-merchant').value.trim(),
              category: $('m-category').value,
              direction: $('m-direction').value,
              originalAmount: Number($('m-amount').value),
              originalCurrency: $('m-currency').value,
              notes: $('m-notes').value.trim() || undefined,
            }),
          });
          showToast('Added expense');
        }
        closeTxModal();
        await loadState();
      } catch (err) {
        showToast(err.message, true);
      } finally {
        submitBtn.disabled = false;
      }
    });

    document.querySelectorAll('#tx-status-pills .pill-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.txFilter = btn.getAttribute('data-filter');
        document.querySelectorAll('#tx-status-pills .pill-btn').forEach((b) =>
          b.classList.toggle('active', b === btn),
        );
        renderTransactionsTable();
      });
    });

    $('filter-bank').addEventListener('change', (e) => {
      state.bankFilter = e.target.value;
      renderTransactionsTable();
    });
    $('filter-category').addEventListener('change', (e) => {
      state.catFilter = e.target.value;
      renderTransactionsTable();
    });
    $('filter-search').addEventListener('input', (e) => {
      state.searchQuery = e.target.value;
      renderTransactionsTable();
    });

    $('budget-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const totalVal = $('cfg-total').value.trim();
      const monthlyVal = $('cfg-monthly').value.trim();
      try {
        await api('/api/dashboard/budget', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            currency: $('cfg-currency').value,
            totalLimit: totalVal ? Number(totalVal) : null,
            monthlyLimit: monthlyVal ? Number(monthlyVal) : null,
            startDate: $('cfg-start').value || null,
            endDate: $('cfg-end').value || null,
          }),
        });
        showToast('Saved budget settings');
        await loadState();
      } catch (err) {
        showToast(err.message, true);
      }
    });

    $('add-bill-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = $('new-bill-name').value.trim();
      const amount = Number($('new-bill-amount').value);
      if (!name || !Number.isFinite(amount) || amount <= 0) return;
      const existing = state.data.budget.config.fixedBills.filter(
        (b) => b.name.toLowerCase() !== name.toLowerCase(),
      );
      existing.push({ name, amount });
      try {
        await api('/api/dashboard/budget', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ fixedBills: existing }),
        });
        $('new-bill-name').value = '';
        $('new-bill-amount').value = '';
        showToast('Added fixed bill: ' + name);
        await loadState();
      } catch (err) {
        showToast(err.message, true);
      }
    });

    $('btn-add-target').addEventListener('click', () => {
      const cat = $('new-target-cat').value.trim();
      const amt = Number($('new-target-amt').value);
      if (!cat || !Number.isFinite(amt) || amt < 0) return;
      state.draftTargets[cat] = amt;
      $('new-target-cat').value = '';
      $('new-target-amt').value = '';
      renderCategoryTargetsEditor();
    });

    $('btn-save-targets').addEventListener('click', async () => {
      try {
        await api('/api/dashboard/budget', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ categoryTargets: state.draftTargets }),
        });
        showToast('Saved category targets');
        await loadState();
      } catch (err) {
        showToast(err.message, true);
      }
    });

    // Boot
    initTheme();
    if (window.location.search.includes('token=')) {
      try {
        window.history.replaceState({}, '', window.location.pathname);
      } catch {}
    }

    if (BOOT.tokenInvalid && !state.apiToken) {
      showGate('That dashboard link expired. Run /dashboard in Telegram for a fresh link or paste your token.');
    } else if (state.signedToken || state.apiToken) {
      loadState().catch(() => {});
    } else {
      showGate();
    }
  </script>
</body>
</html>`;
}
