import type { TrackerStore } from '../../db/store.js';
import type { IngestionSource, UniformTransaction } from '../../types/transaction.js';
import { getOwnString, isPlainRecord } from '../parsers/normalize.js';
import { extractPdfText } from '../parsers/pdf.js';
import type { BankFetchInput, BankStrategy, RawBankPayload } from '../strategy.js';
import type { TdPlaidGateway } from '../td/plaidClient.js';
import { parseRbcToUniform, type RbcRawData } from './rbcParser.js';

export class RbcBankStrategy implements BankStrategy<RbcRawData, 'rbc'> {
  readonly bankCode = 'rbc' as const;
  readonly displayName = 'RBC Royal Bank';
  readonly defaultCurrency = 'CAD';
  readonly supportsScheduledPull = true;

  constructor(
    private readonly store: TrackerStore,
    private readonly plaid: TdPlaidGateway,
  ) {}

  isPullConfigured(): boolean {
    return this.plaid.isConfigured() && this.store.getPlaidConnection('rbc') !== null;
  }

  scoreDocument(filename: string, previewText: string): number {
    const safeFile = typeof filename === 'string' ? filename.toLowerCase() : '';
    const safeText = typeof previewText === 'string' ? previewText.toLowerCase() : '';
    let score = 0;

    if (/\brbc\b|royalbank/.test(safeFile)) score += 10;
    if (
      safeText.includes('royal bank of canada') ||
      safeText.includes('banque royale du canada') ||
      safeText.includes('rbc royal bank')
    ) {
      score += 12;
    }
    if (
      /\brbc\s+(?:visa|avion|ion|mastercard|westjet|cash\s+back|nomi|chequing|savings|mobile|online\s+banking)\b/.test(
        safeText,
      )
    ) {
      score += 10;
    }
    if (
      safeText.includes('description 1') &&
      safeText.includes('description 2') &&
      (safeText.includes('cad$') || safeText.includes('usd$'))
    ) {
      score += 12;
    }
    if (/\brbc\b/.test(safeText)) score += 3;

    return score;
  }

  canHandleDocument(filename: string, previewText: string): boolean {
    return this.scoreDocument(filename, previewText) > 0;
  }

  async fetchRaw(input: BankFetchInput): Promise<RawBankPayload<RbcRawData>> {
    switch (input.kind) {
      case 'pull': {
        const connection = this.store.getPlaidConnection('rbc');
        if (!connection) {
          throw new Error(
            'RBC is not linked via Plaid yet. Run /link_rbc in Telegram to connect your RBC account.',
          );
        }
        const batch = await this.plaid.syncTransactions(
          connection.accessToken,
          connection.cursor,
        );
        if (batch.nextCursor && batch.nextCursor !== connection.cursor) {
          this.store.updatePlaidCursor('rbc', batch.nextCursor);
        }
        return {
          bank: this.bankCode,
          source: 'plaid_sync',
          data: {
            kind: 'plaid_sync',
            transactions: [...(batch.added ?? []), ...(batch.modified ?? [])],
            accounts: batch.accounts ?? [],
          },
        };
      }
      case 'csv':
        return {
          bank: this.bankCode,
          source: 'csv_statement',
          data: { kind: 'csv_text', filename: input.filename, text: input.content },
        };
      case 'pdf': {
        const text = await extractPdfText(input.buffer);
        return {
          bank: this.bankCode,
          source: 'pdf_statement',
          data: { kind: 'pdf_text', filename: input.filename, text },
        };
      }
      case 'webhook': {
        const payload = isPlainRecord(input.payload) ? input.payload : {};
        const declaredSource = getOwnString(payload, 'source')?.trim().toLowerCase();
        const source: IngestionSource =
          declaredSource === 'apple_pay' ||
          declaredSource === 'apple_pay_webhook' ||
          declaredSource === 'wallet'
            ? 'apple_pay_webhook'
            : 'push_webhook';
        return {
          bank: this.bankCode,
          source,
          data: { kind: 'webhook', source, payload, timezone: input.timezone },
        };
      }
    }
  }

  parseToUniform(raw: RawBankPayload<RbcRawData>): UniformTransaction[] {
    if (!isPlainRecord(raw)) return [];
    return parseRbcToUniform(raw.data, this.defaultCurrency);
  }
}
