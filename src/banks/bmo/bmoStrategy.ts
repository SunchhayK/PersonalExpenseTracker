import type { TrackerStore } from '../../db/store.js';
import type { IngestionSource, UniformTransaction } from '../../types/transaction.js';
import { getOwnString, isPlainRecord } from '../parsers/normalize.js';
import { extractPdfText } from '../parsers/pdf.js';
import type { BankFetchInput, BankStrategy, RawBankPayload } from '../strategy.js';
import type { TdPlaidGateway } from '../td/plaidClient.js';
import { parseBmoToUniform, type BmoRawData } from './bmoParser.js';

export class BmoBankStrategy implements BankStrategy<BmoRawData, 'bmo'> {
  readonly bankCode = 'bmo' as const;
  readonly displayName = 'BMO Bank of Montreal';
  readonly defaultCurrency = 'CAD';
  readonly supportsScheduledPull = true;

  constructor(
    private readonly store: TrackerStore,
    private readonly plaid: TdPlaidGateway,
  ) {}

  isPullConfigured(): boolean {
    return this.plaid.isConfigured() && this.store.getPlaidConnection('bmo') !== null;
  }

  scoreDocument(filename: string, previewText: string): number {
    const safeFile = typeof filename === 'string' ? filename.toLowerCase() : '';
    const safeText = typeof previewText === 'string' ? previewText.toLowerCase() : '';
    let score = 0;

    if (/\bbmo\b|bankofmontreal/.test(safeFile)) score += 10;
    if (
      safeText.includes('bank of montreal') ||
      safeText.includes('banque de montreal') ||
      safeText.includes('banque de montréal')
    ) {
      score += 12;
    }
    if (
      /\bbmo\s+(?:mastercard|visa|world\s+elite|cashback|air\s+miles|eclipse|everyday|chequing|savings|alerts|mobile|investorline)\b/.test(
        safeText,
      )
    ) {
      score += 10;
    }
    if (safeText.includes('first bank card') && safeText.includes('transaction amount')) {
      score += 10;
    }
    if (
      safeText.includes('card #') &&
      safeText.includes('posting date') &&
      safeText.includes('transaction amount')
    ) {
      score += 10;
    }
    if (/\bbmo\b/.test(safeText)) score += 3;

    return score;
  }

  canHandleDocument(filename: string, previewText: string): boolean {
    return this.scoreDocument(filename, previewText) > 0;
  }

  async fetchRaw(input: BankFetchInput): Promise<RawBankPayload<BmoRawData>> {
    switch (input.kind) {
      case 'pull': {
        const connection = this.store.getPlaidConnection('bmo');
        if (!connection) {
          throw new Error(
            'BMO is not linked via Plaid yet. Run /link_bmo in Telegram to connect your BMO account.',
          );
        }
        const batch = await this.plaid.syncTransactions(
          connection.accessToken,
          connection.cursor,
        );
        if (batch.nextCursor && batch.nextCursor !== connection.cursor) {
          this.store.updatePlaidCursor('bmo', batch.nextCursor);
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

  parseToUniform(raw: RawBankPayload<BmoRawData>): UniformTransaction[] {
    if (!isPlainRecord(raw)) return [];
    return parseBmoToUniform(raw.data, this.defaultCurrency);
  }
}
