/// <reference types="vite/client" />
import { MarketSymbol } from '../types/trading';

const DAY_SECONDS = 86400;
const MAX_LISTED_DAYS = 5;

export interface SymbolCoverage {
  /** First and last UTC day with data, YYYY-MM-DD */
  start: string;
  end: string;
  /** Days inside the range whose data is known to be incomplete */
  missingDays: string[];
}

export type OfflineManifest = Partial<Record<MarketSymbol, SymbolCoverage>>;

/** Injected by scripts/offline/offlineDataPlugin.ts in `npm run dev:offline`; null otherwise. */
export const OFFLINE_MANIFEST: OfflineManifest | null = readInjectedManifest();

function readInjectedManifest(): OfflineManifest | null {
  const raw: unknown = import.meta.env.VITE_OFFLINE_MANIFEST;
  return typeof raw === 'string' && raw ? (JSON.parse(raw) as OfflineManifest) : null;
}

/** UTC days in [startSec, endSec) that the local data cannot serve. */
export function findMissingDays(
  coverage: SymbolCoverage,
  startSec: number,
  endSec: number
): string[] {
  const missing = new Set(coverage.missingDays);
  const result: string[] = [];
  for (let t = Math.floor(startSec / DAY_SECONDS) * DAY_SECONDS; t < endSec; t += DAY_SECONDS) {
    const day = new Date(t * 1000).toISOString().slice(0, 10);
    if (day < coverage.start || day > coverage.end || missing.has(day)) result.push(day);
  }
  return result;
}

/** Returns a user-facing message when offline data is incomplete, or null when the range is usable. */
export function offlineCoverageError(
  manifest: OfflineManifest | null,
  symbol: MarketSymbol,
  startSec: number,
  endSec: number,
  isEn: boolean
): string | null {
  if (!manifest) return null;
  const coverage = manifest[symbol];
  if (!coverage) {
    return isEn
      ? `No offline data for ${symbol}. Run scripts/offline/prepare_data.py first.`
      : `没有 ${symbol} 的离线数据，请先运行 scripts/offline/prepare_data.py。`;
  }
  const days = findMissingDays(coverage, startSec, endSec);
  if (days.length === 0) return null;
  const listed = days.slice(0, MAX_LISTED_DAYS).join(isEn ? ', ' : '、');
  const more = days.length > MAX_LISTED_DAYS;
  return isEn
    ? `${symbol} offline data is missing ${days.length} day(s): ${listed}${more ? ', …' : ''}. Pick another range.`
    : `${symbol} 离线数据缺 ${days.length} 天：${listed}${more ? ' 等' : ''}，请换一个区间。`;
}

/** Keeps random sessions inside the local data range. */
export function capLatestDayMs(
  manifest: OfflineManifest | null,
  symbol: MarketSymbol,
  defaultMs: number
): number {
  const end = manifest?.[symbol]?.end;
  return end ? Math.min(defaultMs, Date.parse(`${end}T00:00:00Z`)) : defaultMs;
}
