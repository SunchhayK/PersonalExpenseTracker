import type { BankCode, IngestionSource, UniformTransaction } from '../types/transaction.js';

export type BankFetchInput =
  | { kind: 'pull' }
  | { kind: 'pdf'; filename: string; buffer: Buffer }
  | { kind: 'csv'; filename: string; content: string }
  | { kind: 'webhook'; payload: Record<string, unknown>; timezone?: string };

export interface RawBankPayload<TRaw = unknown> {
  bank: BankCode;
  source: IngestionSource;
  data: TRaw;
}

/**
 * Strategy contract for every bank connector.
 *
 * Each bank owns two distinct responsibilities:
 * 1. `fetchRaw`: retrieve or unpack bank-specific raw records (API pull, PDF, CSV, or webhook).
 * 2. `parseToUniform`: pure deterministic function translating raw bank records into `UniformTransaction[]`.
 *
 * To add a 3rd bank: add its code to `BankCode`, implement `BankStrategy<NewBankRaw, 'newbank'>`,
 * and register it with `BankStrategyFactory` in `src/index.ts`.
 */
export interface BankStrategy<TRaw = unknown, TCode extends BankCode = BankCode> {
  readonly bankCode: TCode;
  readonly displayName: string;
  readonly defaultCurrency: string;
  readonly supportsScheduledPull: boolean;

  isPullConfigured(): boolean;
  canHandleDocument(filename: string, previewText: string): boolean;
  /** Optional confidence score (> 0 = match, higher wins) used by BankStrategyFactory.detectForDocument. */
  scoreDocument?(filename: string, previewText: string): number;
  fetchRaw(input: BankFetchInput): Promise<RawBankPayload<TRaw>>;
  parseToUniform(raw: RawBankPayload<TRaw>): UniformTransaction[];
}
