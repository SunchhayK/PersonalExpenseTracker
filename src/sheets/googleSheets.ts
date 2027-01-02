import fs from 'node:fs';
import { google, type sheets_v4 } from 'googleapis';
import type { EnrichedTransaction } from '../types/transaction.js';

export const TRANSACTIONS_SHEET_NAME = 'Transactions';
export const SUMMARY_SHEET_NAME = 'Summary';

export const TRANSACTION_HEADERS = [
  'Date',
  'Timestamp',
  'Bank',
  'Card',
  'Merchant',
  'Category',
  'Original Amount',
  'Currency',
  'Amount (USD)',
  'Amount (CAD)',
  'Direction',
  'Source',
  'FX Date',
  'Notes',
  'Fingerprint',
] as const;

export interface SheetInitResult {
  spreadsheetId: string;
  title: string;
  url: string;
  existingFingerprints: string[];
}

export interface SheetTransactionRow {
  fingerprint: string;
  date: string;
  occurredAt: string;
  bank: string;
  cardLabel: string;
  merchant: string;
  category: string;
  originalAmount: number;
  originalCurrency: string;
  amountUsd: number;
  amountCad: number;
  direction: 'expense' | 'refund';
  source: string;
  fxRateDate: string;
  notes?: string;
}

export interface ExpenseLedger {
  readonly serviceAccountEmail: string | null;
  initializeSheet(spreadsheetId: string): Promise<SheetInitResult>;
  ensureSummaryBankRows?(spreadsheetId: string): Promise<number>;
  appendTransactions(
    spreadsheetId: string,
    transactions: EnrichedTransaction[],
  ): Promise<number>;
  readTransactions?(spreadsheetId: string): Promise<SheetTransactionRow[]>;
  rewriteTransactions?(
    spreadsheetId: string,
    transactions: EnrichedTransaction[],
  ): Promise<number>;
}

/**
 * Extracts a Google Spreadsheet ID from either a full Google Sheets URL or a bare ID.
 */
export function extractSpreadsheetId(input: string): string | null {
  const trimmed = input.trim();
  const urlMatch = trimmed.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  if (urlMatch?.[1]) {
    return urlMatch[1];
  }

  if (/^[a-zA-Z0-9-_]{20,}$/.test(trimmed)) {
    return trimmed;
  }

  return null;
}

/**
 * Prefixes untrusted spreadsheet string cells that begin with formula triggers
 * (=, +, -, @, tab, carriage return, or newline, optionally preceded by whitespace)
 * so Google Sheets USER_ENTERED treats them as literal text.
 */
export function sanitizeSheetCell(value: string): string {
  if (/^[ \t\r\n]*[=+\-@\t\r\n]/.test(value)) {
    return `'${value}`;
  }
  return value;
}

export function transactionToSheetRow(tx: EnrichedTransaction): Array<string | number> {
  if (
    !Number.isFinite(tx.originalAmount) ||
    !Number.isFinite(tx.amountUsd) ||
    !Number.isFinite(tx.amountCad)
  ) {
    throw new Error(`Refusing to write non-finite numeric amount for transaction ${tx.fingerprint}`);
  }

  return [
    sanitizeSheetCell(tx.date),
    sanitizeSheetCell(tx.occurredAt),
    sanitizeSheetCell(tx.bank.toUpperCase()),
    sanitizeSheetCell(tx.cardLabel),
    sanitizeSheetCell(tx.merchant),
    sanitizeSheetCell(tx.category),
    tx.originalAmount,
    sanitizeSheetCell(tx.originalCurrency),
    tx.amountUsd,
    tx.amountCad,
    sanitizeSheetCell(tx.direction),
    sanitizeSheetCell(tx.source),
    sanitizeSheetCell(tx.fxRateDate),
    sanitizeSheetCell(tx.notes ?? ''),
    sanitizeSheetCell(tx.fingerprint),
  ];
}

export class GoogleSheetsLedger implements ExpenseLedger {
  private readonly sheets: sheets_v4.Sheets;
  readonly serviceAccountEmail: string | null;

  constructor(options: {
    jsonPath?: string;
    email?: string;
    privateKey?: string;
  }) {
    let clientEmail = options.email?.trim() || '';
    let privateKey = options.privateKey?.replace(/\\n/g, '\n').trim() || '';

    if ((!clientEmail || !privateKey) && options.jsonPath && fs.existsSync(options.jsonPath)) {
      const raw = JSON.parse(fs.readFileSync(options.jsonPath, 'utf8')) as {
        client_email?: string;
        private_key?: string;
      };
      clientEmail = raw.client_email ?? clientEmail;
      privateKey = raw.private_key ?? privateKey;
    }

    if (!clientEmail || !privateKey) {
      throw new Error(
        'Google Service Account credentials missing. Provide GOOGLE_SERVICE_ACCOUNT_JSON_PATH or GOOGLE_SERVICE_ACCOUNT_EMAIL + GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY.',
      );
    }

    this.serviceAccountEmail = clientEmail;

    const auth = new google.auth.JWT({
      email: clientEmail,
      key: privateKey,
      scopes: ['https://www.googleapis.com/auth/spreadsheets'],
    });

    this.sheets = google.sheets({ version: 'v4', auth });
  }

  async initializeSheet(spreadsheetId: string): Promise<SheetInitResult> {
    const meta = await this.sheets.spreadsheets.get({
      spreadsheetId,
      fields: 'properties.title,sheets.properties',
    });

    const title = meta.data.properties?.title ?? 'Trip Expenses';
    const existingTabs = new Map<string, number>();
    for (const s of meta.data.sheets ?? []) {
      const name = s.properties?.title;
      const id = s.properties?.sheetId;
      if (name && typeof id === 'number') {
        existingTabs.set(name, id);
      }
    }

    const requests: sheets_v4.Schema$Request[] = [];
    if (!existingTabs.has(TRANSACTIONS_SHEET_NAME)) {
      requests.push({
        addSheet: {
          properties: {
            title: TRANSACTIONS_SHEET_NAME,
            gridProperties: { frozenRowCount: 1 },
          },
        },
      });
    }
    if (!existingTabs.has(SUMMARY_SHEET_NAME)) {
      requests.push({
        addSheet: {
          properties: {
            title: SUMMARY_SHEET_NAME,
            gridProperties: { frozenRowCount: 1 },
          },
        },
      });
    }

    if (requests.length > 0) {
      await this.sheets.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: { requests },
      });
    }

    // Ensure header row on Transactions tab
    const headerCheck = await this.sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${TRANSACTIONS_SHEET_NAME}!A1:O1`,
    });
    const firstRow = headerCheck.data.values?.[0] ?? [];
    if (firstRow.length === 0) {
      await this.sheets.spreadsheets.values.update({
        spreadsheetId,
        range: `${TRANSACTIONS_SHEET_NAME}!A1:O1`,
        valueInputOption: 'RAW',
        requestBody: {
          values: [[...TRANSACTION_HEADERS]],
        },
      });
    }

    // Populate live formulas on Summary tab if empty
    const summaryCheck = await this.sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${SUMMARY_SHEET_NAME}!A1:C1`,
    });
    if ((summaryCheck.data.values?.length ?? 0) === 0) {
      await this.sheets.spreadsheets.values.update({
        spreadsheetId,
        range: `${SUMMARY_SHEET_NAME}!A1:C10`,
        valueInputOption: 'USER_ENTERED',
        requestBody: {
          values: [
            ['Metric', 'USD', 'CAD'],
            [
              'Total Spend',
              `=SUM(${TRANSACTIONS_SHEET_NAME}!I2:I)`,
              `=SUM(${TRANSACTIONS_SHEET_NAME}!J2:J)`,
            ],
            [
              'ABA Bank Spend',
              `=SUMIF(${TRANSACTIONS_SHEET_NAME}!C2:C,"ABA",${TRANSACTIONS_SHEET_NAME}!I2:I)`,
              `=SUMIF(${TRANSACTIONS_SHEET_NAME}!C2:C,"ABA",${TRANSACTIONS_SHEET_NAME}!J2:J)`,
            ],
            [
              'TD Canada Spend',
              `=SUMIF(${TRANSACTIONS_SHEET_NAME}!C2:C,"TD",${TRANSACTIONS_SHEET_NAME}!I2:I)`,
              `=SUMIF(${TRANSACTIONS_SHEET_NAME}!C2:C,"TD",${TRANSACTIONS_SHEET_NAME}!J2:J)`,
            ],
            [
              'BMO Spend',
              `=SUMIF(${TRANSACTIONS_SHEET_NAME}!C2:C,"BMO",${TRANSACTIONS_SHEET_NAME}!I2:I)`,
              `=SUMIF(${TRANSACTIONS_SHEET_NAME}!C2:C,"BMO",${TRANSACTIONS_SHEET_NAME}!J2:J)`,
            ],
            [
              'RBC Spend',
              `=SUMIF(${TRANSACTIONS_SHEET_NAME}!C2:C,"RBC",${TRANSACTIONS_SHEET_NAME}!I2:I)`,
              `=SUMIF(${TRANSACTIONS_SHEET_NAME}!C2:C,"RBC",${TRANSACTIONS_SHEET_NAME}!J2:J)`,
            ],
            ['Total Transactions', `=COUNTA(${TRANSACTIONS_SHEET_NAME}!O2:O)`, ''],
          ],
        },
      });
    } else {
      await this.ensureSummaryBankRows(spreadsheetId);
    }

    // Read existing fingerprints so re-attaching a populated sheet never double-logs
    const fpRes = await this.sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${TRANSACTIONS_SHEET_NAME}!O2:O`,
    });
    const existingFingerprints = (fpRes.data.values ?? [])
      .map((row) => String(row[0] ?? '').trim())
      .filter(Boolean);

    return {
      spreadsheetId,
      title,
      url: `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`,
      existingFingerprints,
    };
  }

  /**
   * Appends missing bank spend rows (BMO Spend, RBC Spend) to an already-initialized Summary tab
   * without overwriting or shifting any existing rows.
   */
  async ensureSummaryBankRows(spreadsheetId: string): Promise<number> {
    const existingRes = await this.sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${SUMMARY_SHEET_NAME}!A1:A30`,
    });
    const labels = new Set(
      (existingRes.data.values ?? [])
        .map((row) => String(row[0] ?? '').trim().toLowerCase())
        .filter(Boolean),
    );
    if (labels.size === 0) return 0;

    const bankRows: Array<[string, string, string]> = [
      [
        'BMO Spend',
        `=SUMIF(${TRANSACTIONS_SHEET_NAME}!C2:C,"BMO",${TRANSACTIONS_SHEET_NAME}!I2:I)`,
        `=SUMIF(${TRANSACTIONS_SHEET_NAME}!C2:C,"BMO",${TRANSACTIONS_SHEET_NAME}!J2:J)`,
      ],
      [
        'RBC Spend',
        `=SUMIF(${TRANSACTIONS_SHEET_NAME}!C2:C,"RBC",${TRANSACTIONS_SHEET_NAME}!I2:I)`,
        `=SUMIF(${TRANSACTIONS_SHEET_NAME}!C2:C,"RBC",${TRANSACTIONS_SHEET_NAME}!J2:J)`,
      ],
    ];

    const missing = bankRows.filter(([label]) => !labels.has(label.toLowerCase()));
    if (missing.length === 0) return 0;

    await this.sheets.spreadsheets.values.append({
      spreadsheetId,
      range: `${SUMMARY_SHEET_NAME}!A:C`,
      valueInputOption: 'USER_ENTERED',
      insertDataOption: 'INSERT_ROWS',
      requestBody: {
        values: missing,
      },
    });
    return missing.length;
  }

  async appendTransactions(
    spreadsheetId: string,
    transactions: EnrichedTransaction[],
  ): Promise<number> {
    if (transactions.length === 0) return 0;

    await this.sheets.spreadsheets.values.append({
      spreadsheetId,
      range: `${TRANSACTIONS_SHEET_NAME}!A:O`,
      valueInputOption: 'USER_ENTERED',
      insertDataOption: 'INSERT_ROWS',
      requestBody: {
        values: transactions.map(transactionToSheetRow),
      },
    });

    return transactions.length;
  }

  async readTransactions(spreadsheetId: string): Promise<SheetTransactionRow[]> {
    const res = await this.sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${TRANSACTIONS_SHEET_NAME}!A2:O`,
      valueRenderOption: 'FORMATTED_VALUE',
    });

    const parseSheetNum = (raw: unknown): number => {
      if (typeof raw === 'number') return raw;
      const cleaned = String(raw ?? '').replace(/[$,\s]/g, '');
      const num = Number(cleaned);
      return Number.isFinite(num) ? num : Number.NaN;
    };

    const cleanCell = (raw: unknown): string => String(raw ?? '').trim().replace(/^'/, '');

    const rows: SheetTransactionRow[] = [];
    for (const rawRow of res.data.values ?? []) {
      const fingerprint = cleanCell(rawRow[14]);
      if (!fingerprint) continue;

      const date = cleanCell(rawRow[0]);
      const occurredAt = cleanCell(rawRow[1]);
      const bank = cleanCell(rawRow[2]).toLowerCase();
      const cardLabel = cleanCell(rawRow[3]);
      const merchant = cleanCell(rawRow[4]);
      const category = cleanCell(rawRow[5]);
      const originalAmount = parseSheetNum(rawRow[6]);
      const originalCurrency = cleanCell(rawRow[7]).toUpperCase();
      const amountUsd = parseSheetNum(rawRow[8]);
      const amountCad = parseSheetNum(rawRow[9]);
      const directionRaw = cleanCell(rawRow[10]).toLowerCase();
      const direction: 'expense' | 'refund' = directionRaw === 'refund' ? 'refund' : 'expense';
      const source = cleanCell(rawRow[11]);
      const fxRateDate = cleanCell(rawRow[12]);
      const notes = cleanCell(rawRow[13]) || undefined;

      rows.push({
        fingerprint,
        date,
        occurredAt,
        bank,
        cardLabel,
        merchant,
        category,
        originalAmount,
        originalCurrency,
        amountUsd,
        amountCad,
        direction,
        source,
        fxRateDate,
        notes,
      });
    }

    return rows;
  }

  async rewriteTransactions(
    spreadsheetId: string,
    transactions: EnrichedTransaction[],
  ): Promise<number> {
    await this.sheets.spreadsheets.values.clear({
      spreadsheetId,
      range: `${TRANSACTIONS_SHEET_NAME}!A2:O`,
    });

    const values: Array<Array<string | number>> = [
      [...TRANSACTION_HEADERS],
      ...transactions.map(transactionToSheetRow),
    ];

    await this.sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `${TRANSACTIONS_SHEET_NAME}!A1:O${values.length}`,
      valueInputOption: 'USER_ENTERED',
      requestBody: { values },
    });

    return transactions.length;
  }
}
