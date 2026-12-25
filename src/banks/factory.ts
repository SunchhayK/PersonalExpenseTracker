import type { BankCode } from '../types/transaction.js';
import type { BankStrategy } from './strategy.js';

function normalizeBankCode(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}

export class BankStrategyFactory {
  private readonly strategies = new Map<BankCode, BankStrategy>();

  constructor(initialStrategies: BankStrategy[] = []) {
    for (const strategy of initialStrategies) {
      this.register(strategy);
    }
  }

  register(strategy: BankStrategy): void {
    const code = normalizeBankCode(strategy?.bankCode);
    if (!code) {
      throw new Error('Cannot register bank strategy without a non-empty bankCode');
    }
    this.strategies.set(code as BankCode, strategy);
  }

  get(bankCode: BankCode): BankStrategy {
    const code = normalizeBankCode(bankCode) as BankCode;
    const strategy = this.strategies.get(code);
    if (!strategy) {
      throw new Error(`No bank strategy registered for "${code || String(bankCode)}"`);
    }
    return strategy;
  }

  has(bankCode: string): bankCode is BankCode {
    const code = normalizeBankCode(bankCode);
    return code.length > 0 && this.strategies.has(code as BankCode);
  }

  listCodes(): BankCode[] {
    return Array.from(this.strategies.keys());
  }

  listAll(): BankStrategy[] {
    return Array.from(this.strategies.values());
  }

  listPullStrategies(): BankStrategy[] {
    return this.listAll().filter(
      (strategy) => strategy.supportsScheduledPull && strategy.isPullConfigured(),
    );
  }

  /**
   * Resolves which bank owns an uploaded PDF or CSV document using confidence scoring
   * (falling back to `canHandleDocument` boolean match when `scoreDocument` is omitted).
   */
  detectForDocument(filename: string, previewText: string): BankStrategy | null {
    const safeFilename = typeof filename === 'string' ? filename : '';
    const safePreview = typeof previewText === 'string' ? previewText : '';

    let bestStrategy: BankStrategy | null = null;
    let bestScore = 0;

    for (const strategy of this.strategies.values()) {
      const rawScore =
        typeof strategy.scoreDocument === 'function'
          ? strategy.scoreDocument(safeFilename, safePreview)
          : strategy.canHandleDocument(safeFilename, safePreview)
            ? 1
            : 0;
      const score = Number.isFinite(rawScore) && rawScore > 0 ? rawScore : 0;

      if (score > bestScore) {
        bestScore = score;
        bestStrategy = strategy;
      }
    }

    return bestStrategy;
  }
}
