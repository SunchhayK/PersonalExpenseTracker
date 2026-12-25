import type { TrackerStore } from '../../db/store.js';
import { getOwnString, isPlainRecord } from '../parsers/normalize.js';
import { extractPdfText } from '../parsers/pdf.js';
import type { BankFetchInput, BankStrategy, RawBankPayload } from '../strategy.js';
import type { IngestionSource, UniformTransaction } from '../../types/transaction.js';
import type { TdPlaidGateway } from './plaidClient.js';
import { parseTdToUniform, type TdRawData } from './tdParser.js';

export class TdBankStrategy implements BankStrategy<TdRawData, 'td'> {
  readonly bankCode = 'td' as const;
  readonly displayName = 'TD Canada Trust';
  readonly defaultCurrency = 'CAD';
  readonly supportsScheduledPull = true;

  constructor(
    private readonly store: TrackerStore,
    private readonly plaid: TdPlaidGateway,
  ) {}

  isPullConfigured(): boolean {
    return this.plaid.isConfigured() && this.store.getPlaidConnection('td') !== null;
  }

  scoreDocument(filename: string, previewText: string): number {
    const safeFile = typeof filename === 'string' ? filename.toLowerCase() : '';
    const safeText = typeof previewText === 'string' ? previewText.toLowerCase() : '';
    let score = 0;

    if (/\btd\b|accountactivity|easyweb/.test(safeFile)) score += 10;
    if (safeText.includes('td canada trust') || safeText.includes('toronto-dominion')) score += 12;
    if (safeText.includes('easyweb') || safeText.includes('accountactivity')) score += 10;
    if (/\btd\s+(?:visa|cash\s+back|aeroplan|first\s+class|myspend)\b/.test(safeText)) score += 8;
    if (/\btd\b/.test(safeText)) score += 3;

    return score;
  }

  canHandleDocument(filename: string, previewText: string): boolean {
    return this.scoreDocument(filename, previewText) > 0;
  }

  async fetchRaw(input: BankFetchInput): Promise<RawBankPayload<TdRawData>> {
    switch (input.kind) {
      case 'pull': {
        const connection = this.store.getPlaidConnection('td');
        if (!connection) {
          throw new Error(
            'TD Canada is not linked via Plaid yet. Run /link_td in Telegram once your TD card arrives.',
          );
        }
        const batch = await this.plaid.syncTransactions(
          connection.accessToken,
          connection.cursor,
        );
        if (batch.nextCursor && batch.nextCursor !== connection.cursor) {
          this.store.updatePlaidCursor('td', batch.nextCursor);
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

  parseToUniform(raw: RawBankPayload<TdRawData>): UniformTransaction[] {
    if (!isPlainRecord(raw)) return [];
    return parseTdToUniform(raw.data, this.defaultCurrency);
  }
}
