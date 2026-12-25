import type { TrackerStore } from '../db/store.js';

export interface ConvertedDualCurrency {
  amountUsd: number;
  amountCad: number;
  fxRateDate: string;
}

export interface FxRateFetcher {
  fetchRates(fromCurrency: string, date: string): Promise<{
    usd: number;
    cad: number;
    rateDate: string;
  }>;
}

/**
 * Pegged/regional fallback rates for currencies not covered by ECB/Frankfurter (such as Cambodian Riel KHR).
 * KHR is closely managed around ~4,050 KHR per 1 USD.
 */
const USD_BRIDGE_FALLBACKS: Record<string, number> = {
  KHR: 4050,
  VND: 25400,
  LAK: 21800,
  MMK: 2100,
  TWD: 32.5,
  ARS: 1050,
};

const ISO_CURRENCIES = new Set(Intl.supportedValuesOf('currency'));

export class UnsupportedCurrencyError extends Error {
  constructor(currency: string) {
    super(`Unsupported currency code: ${currency}`);
    this.name = 'UnsupportedCurrencyError';
  }
}

function round2(n: number): number {
  const rounded = Math.round((n + Number.EPSILON) * 100) / 100;
  return rounded === 0 ? 0 : rounded;
}

/**
 * Free, zero-API-key FX fetcher backed by Frankfurter (ECB daily rates)
 * with open.er-api.com fallback for non-ECB currencies like KHR.
 */
export class FreeFxRateFetcher implements FxRateFetcher {
  async fetchRates(
    fromCurrency: string,
    date: string,
  ): Promise<{ usd: number; cad: number; rateDate: string }> {
    const base = fromCurrency.toUpperCase();

    // 1. Try Frankfurter (ECB rates, free & no API key, supports historical dates)
    try {
      const targets = ['USD', 'CAD'].filter((c) => c !== base);
      const url = `https://api.frankfurter.dev/v1/${date}?base=${encodeURIComponent(base)}&symbols=${targets.join(',')}`;
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (res.ok) {
        const data = (await res.json()) as {
          date?: string;
          rates?: Record<string, number>;
        };
        const usd = base === 'USD' ? 1 : data.rates?.USD;
        const cad = base === 'CAD' ? 1 : data.rates?.CAD;
        if (typeof usd === 'number' && typeof cad === 'number') {
          return { usd, cad, rateDate: data.date ?? date };
        }
      }
    } catch {
      // Fall through to open.er-api.com
    }

    // 2. Fallback: open.er-api.com (free, covers 160+ currencies including KHR)
    try {
      const res = await fetch(
        `https://open.er-api.com/v6/latest/${encodeURIComponent(base)}`,
        { signal: AbortSignal.timeout(8000) },
      );
      if (res.ok) {
        const data = (await res.json()) as {
          result?: string;
          rates?: Record<string, number>;
        };
        const usd = base === 'USD' ? 1 : data.rates?.USD;
        const cad = base === 'CAD' ? 1 : data.rates?.CAD;
        if (data.result === 'success' && typeof usd === 'number' && typeof cad === 'number') {
          return { usd, cad, rateDate: date };
        }
      }
    } catch {
      // Fall through to static bridge fallback
    }

    // 3. Last-resort offline bridge for regional currencies like KHR -> USD -> CAD
    const perUsd = Object.hasOwn(USD_BRIDGE_FALLBACKS, base)
      ? USD_BRIDGE_FALLBACKS[base]
      : undefined;
    if (perUsd) {
      const usdToCad = await this.fetchUsdToCadFallback(date);
      return {
        usd: 1 / perUsd,
        cad: (1 / perUsd) * usdToCad,
        rateDate: `${date}-fallback`,
      };
    }

    if (base === 'USD') {
      const usdToCad = await this.fetchUsdToCadFallback(date);
      return { usd: 1, cad: usdToCad, rateDate: `${date}-fallback` };
    }
    if (base === 'CAD') {
      const usdToCad = await this.fetchUsdToCadFallback(date);
      return { usd: 1 / usdToCad, cad: 1, rateDate: `${date}-fallback` };
    }

    throw new Error(`Unable to fetch FX rates for currency ${base}`);
  }

  private async fetchUsdToCadFallback(date: string): Promise<number> {
    try {
      const res = await fetch(
        `https://api.frankfurter.dev/v1/${date}?base=USD&symbols=CAD`,
        { signal: AbortSignal.timeout(5000) },
      );
      if (res.ok) {
        const data = (await res.json()) as { rates?: { CAD?: number } };
        if (typeof data.rates?.CAD === 'number') {
          return data.rates.CAD;
        }
      }
    } catch {
      // ignore
    }
    return 1.39;
  }
}

export class FxConverter {
  constructor(
    private readonly store: TrackerStore,
    private readonly fetcher: FxRateFetcher = new FreeFxRateFetcher(),
  ) {}

  async convertToUsdAndCad(
    amount: number,
    currency: string,
    date: string,
    direction: 'expense' | 'refund',
  ): Promise<ConvertedDualCurrency> {
    if (!Number.isFinite(amount) || amount < 0) {
      throw new Error('Amount must be a finite non-negative number');
    }
    const code = currency.trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(code) || !ISO_CURRENCIES.has(code)) {
      throw new UnsupportedCurrencyError(currency);
    }
    const sign = direction === 'refund' ? -1 : 1;
    const signedAmount = Math.abs(amount) * sign;

    const usdKey = `${code}:USD:${date}`;
    const cadKey = `${code}:CAD:${date}`;

    const cachedUsd = code === 'USD' ? { rate: 1, rateDate: date } : this.store.getCachedFxRate(usdKey);
    const cachedCad = code === 'CAD' ? { rate: 1, rateDate: date } : this.store.getCachedFxRate(cadKey);

    if (cachedUsd && cachedCad) {
      return {
        amountUsd: round2(signedAmount * cachedUsd.rate),
        amountCad: round2(signedAmount * cachedCad.rate),
        fxRateDate: cachedUsd.rateDate || cachedCad.rateDate,
      };
    }

    const rates = await this.fetcher.fetchRates(code, date);
    if (
      !Number.isFinite(rates.usd) ||
      rates.usd <= 0 ||
      !Number.isFinite(rates.cad) ||
      rates.cad <= 0
    ) {
      throw new Error(`Invalid FX rates returned for currency ${code}`);
    }
    if (code !== 'USD') {
      this.store.setCachedFxRate(usdKey, rates.usd, rates.rateDate);
    }
    if (code !== 'CAD') {
      this.store.setCachedFxRate(cadKey, rates.cad, rates.rateDate);
    }

    return {
      amountUsd: round2(signedAmount * rates.usd),
      amountCad: round2(signedAmount * rates.cad),
      fxRateDate: rates.rateDate,
    };
  }
}
