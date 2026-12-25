import { extractPdfText } from '../parsers/pdf.js';
import { isPlainRecord } from '../parsers/normalize.js';
import type { BankFetchInput, BankStrategy, RawBankPayload } from '../strategy.js';
import type { UniformTransaction } from '../../types/transaction.js';
import { parseAbaToUniform, type AbaRawData } from './abaParser.js';

export class AbaBankStrategy implements BankStrategy<AbaRawData, 'aba'> {
  readonly bankCode = 'aba' as const;
  readonly displayName = 'ABA Bank (Cambodia)';
  readonly defaultCurrency = 'USD';
  readonly supportsScheduledPull = false;

  isPullConfigured(): boolean {
    return false;
  }

  scoreDocument(filename: string, previewText: string): number {
    const safeFile = typeof filename === 'string' ? filename.toLowerCase() : '';
    const safeText = typeof previewText === 'string' ? previewText.toLowerCase() : '';
    let score = 0;

    if (/\baba\b|ababank/.test(safeFile)) score += 10;
    if (safeText.includes('advanced bank of asia') || safeText.includes('ababank')) score += 12;
    if (/\baba\s+(?:mobile|business|bank|pay)\b/.test(safeText)) score += 8;
    if (/\baba\b/.test(safeText)) score += 4;
    if (safeText.includes('khqr')) score += 4;
    if (safeText.includes('money out') && safeText.includes('money in')) score += 5;

    return score;
  }

  canHandleDocument(filename: string, previewText: string): boolean {
    return this.scoreDocument(filename, previewText) > 0;
  }

  async fetchRaw(input: BankFetchInput): Promise<RawBankPayload<AbaRawData>> {
    switch (input.kind) {
      case 'pdf': {
        const text = await extractPdfText(input.buffer);
        return {
          bank: this.bankCode,
          source: 'pdf_statement',
          data: { kind: 'pdf_text', filename: input.filename, text },
        };
      }
      case 'csv':
        return {
          bank: this.bankCode,
          source: 'csv_statement',
          data: { kind: 'csv_text', filename: input.filename, text: input.content },
        };
      case 'webhook':
        return {
          bank: this.bankCode,
          source: 'push_webhook',
          data: {
            kind: 'webhook',
            payload: isPlainRecord(input.payload) ? input.payload : {},
            timezone: input.timezone,
          },
        };
      case 'pull':
        throw new Error(
          'ABA Bank does not offer a personal banking API. Drop an ABA PDF/CSV statement in Telegram or forward push alerts to /api/webhooks/aba.',
        );
    }
  }

  parseToUniform(raw: RawBankPayload<AbaRawData>): UniformTransaction[] {
    if (!isPlainRecord(raw)) return [];
    return parseAbaToUniform(raw.data, this.defaultCurrency);
  }
}
