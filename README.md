# Trip Expense Tracker

Personal, zero-cost, single-user expense tracker designed to run on a homeserver. It tracks spending across **ABA Bank (Cambodia)** and **Canadian banks (TD, BMO, RBC)**, converts every transaction into both **USD and CAD**, logs each row into your **Google Sheet**, and sends a daily **8:00 PM Telegram summary**.

## Architecture

The bank layer uses a **Factory + Strategy** pattern so each bank owns how it fetches raw data and how it parses into one canonical `UniformTransaction` model:

```
BankStrategyFactory
├── AbaBankStrategy  (bankCode: "aba")
│   ├── fetchRaw(): PDF statement, CSV statement, or push webhook
│   └── parseToUniform(): parseAbaToUniform() -> UniformTransaction[]
├── TdBankStrategy   (bankCode: "td")
│   ├── fetchRaw(): Plaid Free Trial /transactions/sync, CSV, PDF, or Apple Pay / TD MySpend webhook
│   └── parseToUniform(): parseTdToUniform() -> UniformTransaction[]
├── BmoBankStrategy  (bankCode: "bmo")
│   ├── fetchRaw(): Plaid Free Trial /transactions/sync, BMO CSV/PDF, or Apple Pay / BMO Alerts webhook
│   └── parseToUniform(): parseBmoToUniform() -> UniformTransaction[]
└── RbcBankStrategy  (bankCode: "rbc")
    ├── fetchRaw(): Plaid Free Trial /transactions/sync, RBC CSV/PDF, or Apple Pay / RBC Mobile webhook
    └── parseToUniform(): parseRbcToUniform() -> UniformTransaction[]
```

Every strategy feeds the same pipeline in `src/pipeline/ingestionService.ts`:

1. `strategy.fetchRaw(input)` retrieves bank-specific raw data.
2. `strategy.parseToUniform(raw)` converts it into `UniformTransaction[]` with a deterministic SHA-256 fingerprint.
3. `FxConverter` fetches free daily exchange rates (`api.frankfurter.dev` with `open.er-api.com` fallback for KHR and regional currencies) and caches them in SQLite to populate both `amountUsd` and `amountCad`.
4. `TrackerStore` (built-in `node:sqlite`) deduplicates by fingerprint, external bank ID, and Sheet-seeded hashes, and reconciles real-time phone webhooks against posted statement or Plaid rows within a 2-day window.
5. `GoogleSheetsLedger` appends new rows to your `Transactions` tab and updates a live-formula `Summary` tab.

Adding another bank later requires creating one new `BankStrategy` class and registering it in `BankStrategyFactory` inside `src/index.ts`.

## Zero-cost bank connections

- **ABA Bank (Cambodia):** ABA has no consumer banking API and no aggregator support. Drop an exported ABA PDF or CSV statement directly into Telegram for 100% complete logging, and optionally forward ABA Mobile push notifications to `POST /api/webhooks/aba` for instant alerts. Later statement drops reconcile against earlier phone alerts without creating duplicates.
- **TD, BMO, and RBC (Canada):**
  - **Automated API sync (free):** Plaid's Trial plan for US and Canada is free with up to 10 live bank connections and no expiration countdown. Add `PLAID_CLIENT_ID` and `PLAID_SECRET` to `.env`, run `/link_td`, `/link_bmo`, or `/link_rbc` in Telegram, and open the one-time signed link on your homeserver. The scheduler polls `/transactions/sync` automatically and runs a fresh pull right before the 8:00 PM summary.
  - **Instant Apple Pay taps (free, iPhone):** Add an iOS Shortcuts Transaction automation that sends a `POST` to `/api/webhooks/td`, `/api/webhooks/bmo`, or `/api/webhooks/rbc` on every Apple Pay tap.
  - **Statement fallback (free):** Drop a TD EasyWeb, BMO Online Banking, or RBC Online Banking CSV or PDF statement directly into Telegram.

## Setup on your homeserver

### 1. Create a Telegram bot and find your user ID

1. Message `@BotFather` on Telegram, run `/newbot`, and copy `TELEGRAM_BOT_TOKEN`.
2. Message `@userinfobot` to get your numeric user ID for `TELEGRAM_ALLOWED_USER_ID`. Any other Telegram account is ignored by the bot middleware.

### 2. Create a Google Service Account

1. Open Google Cloud Console, enable the **Google Sheets API**, and create a Service Account with a JSON key.
2. Save the JSON key to `./.secrets/service-account.json`.
3. Create a blank Google Sheet and share it with **Editor** access to the `client_email` inside `service-account.json`.

### 3. Configure `.env` and Cloudflare Tunnel

```bash
cp .env.example .env
# Generate a strong webhook/API secret:
openssl rand -hex 32
```

Fill in `TELEGRAM_BOT_TOKEN`, `TELEGRAM_ALLOWED_USER_ID`, `API_AUTH_TOKEN`, and `PUBLIC_BASE_URL=https://expenses.labyrinth.buzz`. Add `PLAID_CLIENT_ID` and `PLAID_SECRET` whenever your TD Canada card is ready.

In **Cloudflare Zero Trust** -> **Networks** -> **Tunnels** -> your homeserver tunnel -> **Public Hostnames**, add:

- **Subdomain:** `expenses`
- **Domain:** `labyrinth.buzz`
- **Service type:** `HTTP`
- **URL:** `127.0.0.1:3456` (or `expense-tracker:3456` if `cloudflared` shares the same Docker network)

### 4. Start with Docker Compose

```bash
docker compose up -d --build
```

Then open your Telegram bot and send:

```text
/set_sheet https://docs.google.com/spreadsheets/d/YOUR_SHEET_ID/edit
```

The bot verifies access, creates the `Transactions` and `Summary` tabs, and starts logging.

## Telegram commands

- `/settings` — Interactive in-app settings for timezone (defaults to `America/Montreal`), daily summary time (`20:00`), and auto-sync interval (`120 min`). No `.env` edits or restarts needed.
- `/set_sheet <url>` — Connect and initialize your Google Sheet.
- `/sync` — Pull latest transactions from API-connected banks (TD Plaid) and retry any queued Sheets rows.
- `/recent` — Show the last 5 logged transactions with USD/CAD amounts and sync state.
- `/today` — Show today's spending in USD and CAD.
- `/summary YYYY-MM-DD` — Show spending for a specific date.
- `/timezone <IANA>` — Set any custom timezone (e.g. `/timezone America/Montreal` or `/timezone Asia/Phnom_Penh`).
- `/summary_time <HH:MM>` — Set any custom 24-hour daily summary time (e.g. `/summary_time 20:00`).
- `/sync_interval <minutes>` — Set background sync frequency in minutes (5 to 1440).
- `/link_td` — Generate a 10-minute signed link to connect TD Canada via Plaid.
- `/link_bmo` — Generate a 10-minute signed link to connect BMO via Plaid.
- `/link_rbc` — Generate a 10-minute signed link to connect RBC via Plaid.
- `/status` — View active sheet, settings, next summary run, outbox count, and bank sync status.
- **Drop a PDF or CSV file** — Optional fallback: auto-detects ABA, TD, BMO, or RBC (or add caption `aba`, `td`, `bmo`, or `rbc`), parses, converts to USD + CAD, deduplicates, and logs to Google Sheets.

## Automated iOS 27 Shortcuts setup (zero chat drops)

All webhook routes require `Authorization: Bearer <API_AUTH_TOKEN>` (or `x-api-key: <API_AUTH_TOKEN>`).

### 1. ABA Bank automatic capture (iOS 27 Notification trigger)

In Apple **Shortcuts** -> **Automation** -> **+**:

1. Choose **Notification** -> **App: ABA Mobile** -> **Run Immediately**.
2. Add **Get Contents of URL**:
   - Method: `POST`
   - URL: `https://expenses.labyrinth.buzz/api/webhooks/aba`
   - Headers: `Authorization: Bearer <API_AUTH_TOKEN>`, `Content-Type: application/json`
   - Body (JSON):
     ```json
     {
       "title": "<Shortcut Input: Title>",
       "subtitle": "<Shortcut Input: Subtitle>",
       "body": "<Shortcut Input: Body>",
       "receivedAt": "<Current Date (ISO 8601)>"
     }
     ```

### 2. TD Canada instant capture (iOS 27 Wallet + Notification triggers)

- **Automatic posted sync (primary):** Link TD once with `/link_td` via Plaid's free Trial plan.
- **Instant Apple Pay taps (optional):** Create a **Wallet** automation for your TD card with **Run Immediately** posting to `/api/webhooks/td`:
  ```json
  {
    "source": "apple_pay",
    "amount": "<Transaction Amount>",
    "currency": "CAD",
    "merchant": "<Merchant>",
    "card": "TD Visa"
  }
  ```
- **Online TD card purchases (optional):** Create a **Notification** automation for **TD** or **TD MySpend** posting `{ title, subtitle, body, receivedAt }` to `/api/webhooks/td`. Any instant tap or alert automatically reconciles against the posted Plaid transaction without creating duplicates.

### 3. Offline durability queue for travel

If you swipe while offline or on weak roaming, have your Shortcut catch a failed request by appending `{ "bank": "aba", "title": ..., "body": ..., "receivedAt": ... }` to a local file in `Shortcuts/pending-expenses.json`, then run a **Time of Day (7:45 PM)** or **Wi-Fi Connected** automation that posts the queued array to `POST /api/webhooks/batch` and clears the file on `200 OK`:

```json
{
  "events": [
    {
      "bank": "aba",
      "title": "ABA Mobile",
      "body": "Paid $12.50 at BROWN COFFEE with Visa *1234",
      "receivedAt": "2026-12-24T10:15:00Z"
    }
  ]
}
```

## Development

```bash
npm install
npm run typecheck
npm test
npm run dev
```
