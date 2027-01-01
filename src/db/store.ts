import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SheetTransactionRow } from '../sheets/googleSheets.js';
import type {
  BankCode,
  EnrichedTransaction,
  IngestionSource,
  StoredTransaction,
} from '../types/transaction.js';

export interface PlaidConnectionRecord {
  bank: BankCode;
  itemId: string;
  accessToken: string;
  cursor: string | null;
  institutionName: string;
  updatedAt: string;
}

export interface SyncLogRecord {
  bank: BankCode;
  source: IngestionSource;
  syncedAt: string;
  insertedCount: number;
  skippedCount: number;
  status: 'ok' | 'error';
  errorMessage: string | null;
}

const ENCRYPTED_TOKEN_PREFIX = 'enc:v1:';
const AES_GCM_IV_BYTES = 12;
const AES_GCM_TAG_BYTES = 16;

export class TrackerStore {
  private readonly db: DatabaseSync;
  private readonly encryptionKey: Buffer | null;

  constructor(dbPath: string, encryptionSecret?: string) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.encryptionKey =
      typeof encryptionSecret === 'string' && encryptionSecret.trim().length > 0
        ? crypto.createHash('sha256').update('plaid-token-v1:').update(encryptionSecret).digest()
        : null;
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.initSchema();
  }

  private encryptAccessToken(plaintext: string): string {
    if (!this.encryptionKey) {
      return plaintext;
    }
    const iv = crypto.randomBytes(AES_GCM_IV_BYTES);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.encryptionKey, iv);
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return `${ENCRYPTED_TOKEN_PREFIX}${iv.toString('base64url')}:${authTag.toString('base64url')}:${encrypted.toString('base64url')}`;
  }

  private decryptAccessToken(stored: string): string {
    if (!stored.startsWith(ENCRYPTED_TOKEN_PREFIX)) {
      return stored;
    }
    if (!this.encryptionKey) {
      throw new Error('Cannot decrypt Plaid access token without an encryption secret.');
    }
    const parts = stored.slice(ENCRYPTED_TOKEN_PREFIX.length).split(':');
    if (parts.length !== 3) {
      throw new Error('Malformed encrypted Plaid access token.');
    }
    const [ivB64, tagB64, ctB64] = parts as [string, string, string];
    const iv = Buffer.from(ivB64, 'base64url');
    const authTag = Buffer.from(tagB64, 'base64url');
    const ciphertext = Buffer.from(ctB64, 'base64url');
    if (iv.length !== AES_GCM_IV_BYTES || authTag.length !== AES_GCM_TAG_BYTES) {
      throw new Error('Invalid encrypted Plaid access token metadata.');
    }
    const decipher = crypto.createDecipheriv('aes-256-gcm', this.encryptionKey, iv);
    decipher.setAuthTag(authTag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS transactions (
        fingerprint TEXT PRIMARY KEY,
        external_id TEXT,
        date TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        bank TEXT NOT NULL,
        card_label TEXT NOT NULL,
        merchant TEXT NOT NULL,
        category TEXT NOT NULL,
        original_amount REAL NOT NULL,
        original_currency TEXT NOT NULL,
        direction TEXT NOT NULL,
        amount_usd REAL NOT NULL,
        amount_cad REAL NOT NULL,
        fx_rate_date TEXT NOT NULL,
        source TEXT NOT NULL,
        notes TEXT,
        sheet_synced INTEGER NOT NULL DEFAULT 0,
        is_fixed_override INTEGER NOT NULL DEFAULT 0,
        is_excluded INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_tx_date ON transactions(date);
      CREATE INDEX IF NOT EXISTS idx_tx_external_id ON transactions(bank, external_id);
      CREATE INDEX IF NOT EXISTS idx_tx_reconcile ON transactions(bank, original_currency, original_amount, date);

      CREATE TABLE IF NOT EXISTS fx_rates (
        cache_key TEXT PRIMARY KEY,
        rate REAL NOT NULL,
        rate_date TEXT NOT NULL,
        fetched_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS plaid_connections (
        bank TEXT PRIMARY KEY,
        item_id TEXT NOT NULL,
        access_token TEXT NOT NULL,
        cursor TEXT,
        institution_name TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sync_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        bank TEXT NOT NULL,
        source TEXT NOT NULL,
        synced_at TEXT NOT NULL,
        inserted_count INTEGER NOT NULL,
        skipped_count INTEGER NOT NULL,
        status TEXT NOT NULL,
        error_message TEXT
      );

      CREATE TABLE IF NOT EXISTS sheet_fingerprints (
        fingerprint TEXT PRIMARY KEY,
        seeded_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS reconciled_fingerprints (
        fingerprint TEXT PRIMARY KEY,
        target_fingerprint TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS used_link_nonces (
        nonce TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL
      );
    `);

    // Migrate existing databases created before newer transaction columns existed.
    // Rows from legacy versions were only inserted after Google Sheets append succeeded.
    const cols = this.db
      .prepare('PRAGMA table_info(transactions)')
      .all() as Array<{ name: string }>;
    if (!cols.some((col) => col.name === 'sheet_synced')) {
      this.db.exec('ALTER TABLE transactions ADD COLUMN sheet_synced INTEGER NOT NULL DEFAULT 1;');
    }
    if (!cols.some((col) => col.name === 'is_fixed_override')) {
      this.db.exec('ALTER TABLE transactions ADD COLUMN is_fixed_override INTEGER NOT NULL DEFAULT 0;');
    }
    if (!cols.some((col) => col.name === 'is_excluded')) {
      this.db.exec('ALTER TABLE transactions ADD COLUMN is_excluded INTEGER NOT NULL DEFAULT 0;');
    }
    this.db.exec(
      'CREATE INDEX IF NOT EXISTS idx_tx_sheet_synced ON transactions(sheet_synced, created_at);',
    );
    const hasDuplicateExternalIds = this.db
      .prepare(
        `SELECT 1 FROM transactions
         WHERE external_id IS NOT NULL
         GROUP BY bank, external_id
         HAVING COUNT(*) > 1
         LIMIT 1`,
      )
      .get();
    if (!hasDuplicateExternalIds) {
      this.db.exec(
        `CREATE UNIQUE INDEX IF NOT EXISTS idx_tx_unique_external_id
         ON transactions(bank, external_id)
         WHERE external_id IS NOT NULL;`,
      );
    }
  }

  ping(): boolean {
    try {
      const row = this.db.prepare('SELECT 1 AS ok').get() as { ok: number } | undefined;
      return row?.ok === 1;
    } catch {
      return false;
    }
  }

  close(): void {
    this.db.close();
  }

  getSetting(key: string): string | null {
    const row = this.db
      .prepare('SELECT value FROM settings WHERE key = ?')
      .get(key) as { value: string } | undefined;
    return row ? row.value : null;
  }

  setSetting(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO settings (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, value, new Date().toISOString());
  }

  seedSheetFingerprints(fingerprints: string[]): void {
    const stmt = this.db.prepare(
      `INSERT OR IGNORE INTO sheet_fingerprints (fingerprint, seeded_at) VALUES (?, ?)`,
    );
    const now = new Date().toISOString();
    for (const fp of fingerprints) {
      stmt.run(fp, now);
    }
  }

  hasTransaction(fingerprint: string, bank: BankCode, externalId?: string): boolean {
    const byFingerprint = this.db
      .prepare('SELECT 1 FROM transactions WHERE fingerprint = ?')
      .get(fingerprint);
    if (byFingerprint) return true;

    const bySheetSeed = this.db
      .prepare('SELECT 1 FROM sheet_fingerprints WHERE fingerprint = ?')
      .get(fingerprint);
    if (bySheetSeed) return true;

    const byReconciled = this.db
      .prepare('SELECT 1 FROM reconciled_fingerprints WHERE fingerprint = ?')
      .get(fingerprint);
    if (byReconciled) return true;

    if (externalId) {
      const byExternal = this.db
        .prepare('SELECT 1 FROM transactions WHERE bank = ? AND external_id = ?')
        .get(bank, externalId);
      if (byExternal) return true;
    }

    return false;
  }

  /**
   * Checks if a newly arriving authoritative transaction (statement or Plaid)
   * already exists as a real-time webhook event from the same bank with identical
   * amount & currency within +/- 3 days. If found, returns its existing fingerprint.
   */
  findReconcilableWebhookMatch(tx: EnrichedTransaction): string | null {
    const authoritativeSources: IngestionSource[] = [
      'plaid_sync',
      'pdf_statement',
      'csv_statement',
    ];
    if (!authoritativeSources.includes(tx.source)) {
      return null;
    }

    const row = this.db
      .prepare(
        `SELECT fingerprint FROM transactions
         WHERE bank = ?
           AND original_currency = ?
           AND ROUND(ABS(original_amount - ?), 6) < 0.005
           AND direction = ?
           AND source IN ('apple_pay_webhook', 'push_webhook')
           AND ABS(julianday(date) - julianday(?)) <= 3
         LIMIT 1`,
      )
      .get(
        tx.bank,
        tx.originalCurrency,
        tx.originalAmount,
        tx.direction,
        tx.date,
      ) as { fingerprint: string } | undefined;

    return row ? row.fingerprint : null;
  }

  markReconciled(existingFingerprint: string, authoritative: EnrichedTransaction): void {
    const result = this.db
      .prepare(
        `UPDATE transactions
         SET external_id = COALESCE(?, external_id),
             merchant = ?,
             source = ?,
             notes = COALESCE(?, notes)
         WHERE fingerprint = ?`,
      )
      .run(
        authoritative.externalId ?? null,
        authoritative.merchant,
        authoritative.source,
        authoritative.notes ?? null,
        existingFingerprint,
      );
    if (Number(result.changes) === 1) {
      this.db
        .prepare(
          `INSERT OR IGNORE INTO reconciled_fingerprints (fingerprint, target_fingerprint, created_at)
           VALUES (?, ?, ?)`,
        )
        .run(authoritative.fingerprint, existingFingerprint, new Date().toISOString());
    }
  }

  insertTransaction(tx: EnrichedTransaction, options?: { sheetSynced?: boolean }): boolean {
    const sheetSynced = options?.sheetSynced ? 1 : 0;
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO transactions (
          fingerprint, external_id, date, occurred_at, bank, card_label,
          merchant, category, original_amount, original_currency, direction,
          amount_usd, amount_cad, fx_rate_date, source, notes, sheet_synced, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        tx.fingerprint,
        tx.externalId ?? null,
        tx.date,
        tx.occurredAt,
        tx.bank,
        tx.cardLabel,
        tx.merchant,
        tx.category,
        tx.originalAmount,
        tx.originalCurrency,
        tx.direction,
        tx.amountUsd,
        tx.amountCad,
        tx.fxRateDate,
        tx.source,
        tx.notes ?? null,
        sheetSynced,
        new Date().toISOString(),
      );
    return Number(result.changes) === 1;
  }

  /**
   * Atomically deduplicates, reconciles authoritative records against prior webhooks,
   * or inserts a new transaction into SQLite (defaulting to sheet_synced = 0 for outbox delivery).
   */
  reconcileOrInsertTransaction(
    tx: EnrichedTransaction,
    options?: { sheetSynced?: boolean },
  ): 'inserted' | 'reconciled' | 'duplicate' {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (this.hasTransaction(tx.fingerprint, tx.bank, tx.externalId)) {
        this.db.exec('COMMIT');
        return 'duplicate';
      }

      const reconcilableFingerprint = this.findReconcilableWebhookMatch(tx);
      if (reconcilableFingerprint) {
        this.markReconciled(reconcilableFingerprint, tx);
        this.db.exec('COMMIT');
        return 'reconciled';
      }

      const inserted = this.insertTransaction(tx, options);
      this.db.exec('COMMIT');
      return inserted ? 'inserted' : 'duplicate';
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  private mapRowToTransaction(row: Record<string, unknown>): StoredTransaction {
    return {
      fingerprint: String(row.fingerprint),
      externalId: row.external_id ? String(row.external_id) : undefined,
      date: String(row.date),
      occurredAt: String(row.occurred_at),
      bank: String(row.bank) as BankCode,
      cardLabel: String(row.card_label),
      merchant: String(row.merchant),
      category: String(row.category),
      originalAmount: Number(row.original_amount),
      originalCurrency: String(row.original_currency),
      direction: String(row.direction) as 'expense' | 'refund',
      amountUsd: Number(row.amount_usd),
      amountCad: Number(row.amount_cad),
      fxRateDate: String(row.fx_rate_date),
      source: String(row.source) as IngestionSource,
      notes: row.notes ? String(row.notes) : undefined,
      sheetSynced: Boolean(row.sheet_synced),
      isFixedOverride: Boolean(row.is_fixed_override),
      isExcluded: Boolean(row.is_excluded),
    };
  }

  getTransactionByFingerprint(fingerprint: string): StoredTransaction | null {
    const row = this.db
      .prepare('SELECT * FROM transactions WHERE fingerprint = ?')
      .get(fingerprint) as Record<string, unknown> | undefined;
    return row ? this.mapRowToTransaction(row) : null;
  }

  findTransactionByPrefix(prefix: string): StoredTransaction | null {
    const trimmed = prefix.trim();
    if (!trimmed) return null;
    const exact = this.getTransactionByFingerprint(trimmed);
    if (exact) return exact;
    const row = this.db
      .prepare(
        `SELECT * FROM transactions
         WHERE fingerprint LIKE ?
         ORDER BY occurred_at DESC, created_at DESC
         LIMIT 1`,
      )
      .get(`${trimmed}%`) as Record<string, unknown> | undefined;
    return row ? this.mapRowToTransaction(row) : null;
  }

  getAllTransactions(): StoredTransaction[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM transactions
         ORDER BY date DESC, occurred_at DESC, created_at DESC, rowid DESC`,
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapRowToTransaction(row));
  }

  getActiveTransactionsChronological(): StoredTransaction[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM transactions
         WHERE is_excluded = 0
         ORDER BY date ASC, occurred_at ASC, created_at ASC, rowid ASC`,
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapRowToTransaction(row));
  }

  setTransactionFixedOverride(fingerprint: string, isFixed: boolean): boolean {
    const result = this.db
      .prepare('UPDATE transactions SET is_fixed_override = ? WHERE fingerprint = ?')
      .run(isFixed ? 1 : 0, fingerprint);
    return Number(result.changes) === 1;
  }

  setTransactionExcluded(fingerprint: string, isExcluded: boolean): boolean {
    const result = this.db
      .prepare(
        'UPDATE transactions SET is_excluded = ?, sheet_synced = 0 WHERE fingerprint = ?',
      )
      .run(isExcluded ? 1 : 0, fingerprint);
    return Number(result.changes) === 1;
  }

  updateTransaction(
    fingerprint: string,
    patch: {
      date?: string;
      merchant?: string;
      category?: string;
      notes?: string | null;
      isFixedOverride?: boolean;
      isExcluded?: boolean;
    },
  ): StoredTransaction | null {
    const existing = this.getTransactionByFingerprint(fingerprint);
    if (!existing) return null;

    const nextDate = patch.date ?? existing.date;
    const nextMerchant = patch.merchant ?? existing.merchant;
    const nextCategory = patch.category ?? existing.category;
    const nextNotes = patch.notes === undefined ? (existing.notes ?? null) : patch.notes;
    const nextFixed =
      patch.isFixedOverride === undefined
        ? existing.isFixedOverride
          ? 1
          : 0
        : patch.isFixedOverride
          ? 1
          : 0;
    const nextExcluded =
      patch.isExcluded === undefined
        ? existing.isExcluded
          ? 1
          : 0
        : patch.isExcluded
          ? 1
          : 0;

    this.db
      .prepare(
        `UPDATE transactions
         SET date = ?,
             merchant = ?,
             category = ?,
             notes = ?,
             is_fixed_override = ?,
             is_excluded = ?
         WHERE fingerprint = ?`,
      )
      .run(nextDate, nextMerchant, nextCategory, nextNotes, nextFixed, nextExcluded, fingerprint);

    return this.getTransactionByFingerprint(fingerprint);
  }

  deleteTransaction(fingerprint: string): boolean {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const res = this.db
        .prepare('DELETE FROM transactions WHERE fingerprint = ?')
        .run(fingerprint);
      this.db
        .prepare('DELETE FROM reconciled_fingerprints WHERE target_fingerprint = ? OR fingerprint = ?')
        .run(fingerprint, fingerprint);
      this.db.prepare('DELETE FROM sheet_fingerprints WHERE fingerprint = ?').run(fingerprint);
      this.db.exec('COMMIT');
      return Number(res.changes) > 0;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * Atomically consumes a signed link nonce (Unix epoch seconds expiresAt) so links are single-use.
   * Purges expired nonces and returns true on first use, false on replay or invalid input.
   */
  consumeLinkNonce(nonce: string, expiresAt: number): boolean {
    const trimmed = nonce.trim();
    if (!trimmed || !Number.isFinite(expiresAt)) {
      return false;
    }
    const nowSec = Math.floor(Date.now() / 1000);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM used_link_nonces WHERE expires_at <= ?').run(nowSec);
      const result = this.db
        .prepare('INSERT OR IGNORE INTO used_link_nonces (nonce, expires_at) VALUES (?, ?)')
        .run(trimmed, Math.floor(expiresAt));
      this.db.exec('COMMIT');
      return Number(result.changes) === 1;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  getUnsyncedTransactions(limit?: number): StoredTransaction[] {
    const sql = limit
      ? `SELECT * FROM transactions WHERE sheet_synced = 0 AND is_excluded = 0 ORDER BY created_at ASC, rowid ASC LIMIT ?`
      : `SELECT * FROM transactions WHERE sheet_synced = 0 AND is_excluded = 0 ORDER BY created_at ASC, rowid ASC`;
    const rows = (
      limit
        ? this.db.prepare(sql).all(Math.max(1, Math.floor(limit)))
        : this.db.prepare(sql).all()
    ) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapRowToTransaction(row));
  }

  getUnsyncedCount(): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS count FROM transactions WHERE sheet_synced = 0 AND is_excluded = 0')
      .get() as { count: number };
    return Number(row.count);
  }

  countUnsyncedByFingerprints(fingerprints: string[]): number {
    if (fingerprints.length === 0) return 0;
    const placeholders = fingerprints.map(() => '?').join(',');
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count FROM transactions
         WHERE sheet_synced = 0 AND is_excluded = 0 AND fingerprint IN (${placeholders})`,
      )
      .get(...fingerprints) as { count: number };
    return Number(row.count);
  }

  markTransactionsSheetSynced(fingerprints: string[]): number {
    if (fingerprints.length === 0) return 0;
    const stmt = this.db.prepare(
      'UPDATE transactions SET sheet_synced = 1 WHERE fingerprint = ? AND sheet_synced = 0',
    );
    let updated = 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const fp of fingerprints) {
        updated += Number(stmt.run(fp).changes);
      }
      this.db.exec('COMMIT');
      return updated;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * Reconciles already-synced local SQLite rows (sheet_synced = 1) against the live
   * Google Sheets Transactions tab. Rows removed from the Sheet are deleted locally,
   * and edits made in the Sheet are mirrored back to SQLite. Unsynced outbox rows
   * (sheet_synced = 0) are never deleted.
   */
  reconcileWithSheetRows(sheetRows: SheetTransactionRow[]): {
    deletedCount: number;
    updatedCount: number;
  } {
    const presentByFp = new Map<string, SheetTransactionRow>();
    for (const row of sheetRows) {
      if (row.fingerprint) {
        presentByFp.set(row.fingerprint, row);
      }
    }

    let deletedCount = 0;
    let updatedCount = 0;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const localSynced = this.db
        .prepare('SELECT * FROM transactions WHERE sheet_synced = 1 AND is_excluded = 0')
        .all() as Array<Record<string, unknown>>;

      const deleteTx = this.db.prepare(
        'DELETE FROM transactions WHERE fingerprint = ? AND sheet_synced = 1',
      );
      const deleteAliases = this.db.prepare(
        'DELETE FROM reconciled_fingerprints WHERE target_fingerprint = ? OR fingerprint = ?',
      );
      const deleteSeeded = this.db.prepare('DELETE FROM sheet_fingerprints WHERE fingerprint = ?');
      const updateTx = this.db.prepare(
        `UPDATE transactions
         SET date = ?,
             card_label = ?,
             merchant = ?,
             category = ?,
             original_amount = ?,
             original_currency = ?,
             amount_usd = ?,
             amount_cad = ?,
             direction = ?,
             notes = ?
         WHERE fingerprint = ? AND sheet_synced = 1`,
      );

      for (const rawLocal of localSynced) {
        const local = this.mapRowToTransaction(rawLocal);
        const remote = presentByFp.get(local.fingerprint);

        if (!remote) {
          const res = deleteTx.run(local.fingerprint);
          if (Number(res.changes) > 0) {
            deletedCount += 1;
          }
          deleteAliases.run(local.fingerprint, local.fingerprint);
          deleteSeeded.run(local.fingerprint);
          continue;
        }

        const nextDate = /^\d{4}-\d{2}-\d{2}$/.test(remote.date) ? remote.date : local.date;
        const nextCard = remote.cardLabel || local.cardLabel;
        const nextMerchant = remote.merchant || local.merchant;
        const nextCategory = remote.category || local.category;
        const nextOrigAmount =
          Number.isFinite(remote.originalAmount) && remote.originalAmount > 0
            ? remote.originalAmount
            : local.originalAmount;
        const nextOrigCcy =
          /^[A-Z]{3}$/.test(remote.originalCurrency)
            ? remote.originalCurrency
            : local.originalCurrency;
        const nextUsd = Number.isFinite(remote.amountUsd) ? remote.amountUsd : local.amountUsd;
        const nextCad = Number.isFinite(remote.amountCad) ? remote.amountCad : local.amountCad;
        const nextDirection = remote.direction;
        const nextNotes = remote.notes ?? null;

        const changed =
          nextDate !== local.date ||
          nextCard !== local.cardLabel ||
          nextMerchant !== local.merchant ||
          nextCategory !== local.category ||
          Math.abs(nextOrigAmount - local.originalAmount) > 0.0001 ||
          nextOrigCcy !== local.originalCurrency ||
          Math.abs(nextUsd - local.amountUsd) > 0.0001 ||
          Math.abs(nextCad - local.amountCad) > 0.0001 ||
          nextDirection !== local.direction ||
          (nextNotes ?? undefined) !== local.notes;

        if (changed) {
          updateTx.run(
            nextDate,
            nextCard,
            nextMerchant,
            nextCategory,
            nextOrigAmount,
            nextOrigCcy,
            nextUsd,
            nextCad,
            nextDirection,
            nextNotes,
            local.fingerprint,
          );
          updatedCount += 1;
        }
      }

      // Also prune stale seeded fingerprints removed from the Sheet
      const seededRows = this.db
        .prepare('SELECT fingerprint FROM sheet_fingerprints')
        .all() as Array<{ fingerprint: string }>;
      for (const seeded of seededRows) {
        if (!presentByFp.has(seeded.fingerprint)) {
          deleteSeeded.run(seeded.fingerprint);
        }
      }

      this.db.exec('COMMIT');
      return { deletedCount, updatedCount };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  getRecentTransactions(limit = 5): StoredTransaction[] {
    const clamped = Math.min(100, Math.max(1, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `SELECT * FROM transactions
         ORDER BY occurred_at DESC, created_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(clamped) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapRowToTransaction(row));
  }

  getTransactionsByDate(date: string): StoredTransaction[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM transactions
         WHERE date = ?
         ORDER BY occurred_at ASC, created_at ASC`,
      )
      .all(date) as Array<Record<string, unknown>>;

    return rows.map((row) => this.mapRowToTransaction(row));
  }

  getTransactionsInRange(startDate: string, endDate: string): StoredTransaction[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM transactions
         WHERE date >= ? AND date <= ?
         ORDER BY date ASC, occurred_at ASC, created_at ASC`,
      )
      .all(startDate, endDate) as Array<Record<string, unknown>>;

    return rows.map((row) => this.mapRowToTransaction(row));
  }

  getTotalTransactionCount(): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS count FROM transactions WHERE is_excluded = 0')
      .get() as {
      count: number;
    };
    return Number(row.count);
  }

  getExcludedTransactionCount(): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS count FROM transactions WHERE is_excluded = 1')
      .get() as {
      count: number;
    };
    return Number(row.count);
  }

  getCachedFxRate(cacheKey: string): { rate: number; rateDate: string } | null {
    const row = this.db
      .prepare('SELECT rate, rate_date FROM fx_rates WHERE cache_key = ?')
      .get(cacheKey) as { rate: number; rate_date: string } | undefined;
    return row ? { rate: Number(row.rate), rateDate: String(row.rate_date) } : null;
  }

  setCachedFxRate(cacheKey: string, rate: number, rateDate: string): void {
    this.db
      .prepare(
        `INSERT INTO fx_rates (cache_key, rate, rate_date, fetched_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(cache_key) DO UPDATE SET
           rate = excluded.rate,
           rate_date = excluded.rate_date,
           fetched_at = excluded.fetched_at`,
      )
      .run(cacheKey, rate, rateDate, new Date().toISOString());
  }

  savePlaidConnection(record: PlaidConnectionRecord): void {
    this.db
      .prepare(
        `INSERT INTO plaid_connections (bank, item_id, access_token, cursor, institution_name, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(bank) DO UPDATE SET
           item_id = excluded.item_id,
           access_token = excluded.access_token,
           cursor = excluded.cursor,
           institution_name = excluded.institution_name,
           updated_at = excluded.updated_at`,
      )
      .run(
        record.bank,
        record.itemId,
        this.encryptAccessToken(record.accessToken),
        record.cursor,
        record.institutionName,
        record.updatedAt,
      );
  }

  getPlaidConnection(bank: BankCode): PlaidConnectionRecord | null {
    const row = this.db
      .prepare('SELECT * FROM plaid_connections WHERE bank = ?')
      .get(bank) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      bank: String(row.bank) as BankCode,
      itemId: String(row.item_id),
      accessToken: this.decryptAccessToken(String(row.access_token)),
      cursor: row.cursor ? String(row.cursor) : null,
      institutionName: String(row.institution_name),
      updatedAt: String(row.updated_at),
    };
  }

  updatePlaidCursor(bank: BankCode, cursor: string): void {
    this.db
      .prepare('UPDATE plaid_connections SET cursor = ?, updated_at = ? WHERE bank = ?')
      .run(cursor, new Date().toISOString(), bank);
  }

  recordSyncLog(log: SyncLogRecord): void {
    this.db
      .prepare(
        `INSERT INTO sync_logs (bank, source, synced_at, inserted_count, skipped_count, status, error_message)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        log.bank,
        log.source,
        log.syncedAt,
        log.insertedCount,
        log.skippedCount,
        log.status,
        log.errorMessage,
      );
  }

  getLatestSyncByBank(): Record<string, SyncLogRecord> {
    const rows = this.db
      .prepare(
        `SELECT s.* FROM sync_logs s
         INNER JOIN (
           SELECT bank, MAX(id) AS max_id FROM sync_logs GROUP BY bank
         ) latest ON s.id = latest.max_id`,
      )
      .all() as Array<Record<string, unknown>>;

    const result: Record<string, SyncLogRecord> = {};
    for (const row of rows) {
      const bank = String(row.bank) as BankCode;
      Object.defineProperty(result, bank, {
        value: {
          bank,
          source: String(row.source) as IngestionSource,
          syncedAt: String(row.synced_at),
          insertedCount: Number(row.inserted_count),
          skippedCount: Number(row.skipped_count),
          status: String(row.status) as 'ok' | 'error',
          errorMessage: row.error_message ? String(row.error_message) : null,
        },
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    return result;
  }
}
