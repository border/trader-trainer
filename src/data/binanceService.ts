import { getBucketTime } from '../engine/aggregator';
import { ALL_TIMEFRAMES, Candle, MarketSymbol, TIMEFRAME_SECONDS, Timeframe } from '../types/trading';
import { getAssetSpec, roundAssetPrice } from './assets';
import { OFFLINE_MANIFEST, offlineCoverageError } from './offlineMode';
import { getCachedKlines, setCachedKlines } from './storage';

const BINANCE_ENDPOINTS = OFFLINE_MANIFEST
  ? ['/api/offline/klines']
  : ['https://data-api.binance.vision/api/v3/klines', 'https://api.binance.com/api/v3/klines'];

export interface MarketDataset {
  symbol: MarketSymbol;
  preWarm: Record<Timeframe, Candle[]>;
  minuteBars: Candle[];
  source: 'BINANCE' | 'DUKASCOPY' | 'SYNTHETIC_FALLBACK';
  /** Start timestamp of the 3~5s opening warmup fly-through */
  flythroughStartClock: number;
}

type BinanceKlineRaw = [
  number, // openTime ms
  string, // open
  string, // high
  string, // low
  string, // close
  string, // volume
  ...unknown[],
];

type CompactTuple = [number, number, number, number, number, number];

function parseBinanceRows(rows: BinanceKlineRaw[]): Candle[] {
  return rows.map((r) => ({
    time: Math.floor(r[0] / 1000),
    open: parseFloat(r[1]),
    high: parseFloat(r[2]),
    low: parseFloat(r[3]),
    close: parseFloat(r[4]),
    volume: parseFloat(r[5]),
  }));
}

function parseCompactTuples(tuples: CompactTuple[]): Candle[] {
  return tuples.map((t) => ({
    time: t[0],
    open: t[1],
    high: t[2],
    low: t[3],
    close: t[4],
    volume: t[5],
  }));
}

function rollupCandles(bars: Candle[], tf: Timeframe): Candle[] {
  if (bars.length === 0) return [];
  const sorted = [...bars].sort((a, b) => a.time - b.time);
  const out: Candle[] = [];
  for (const b of sorted) {
    const bucket = getBucketTime(b.time, tf);
    const last = out[out.length - 1];
    if (!last || last.time !== bucket) {
      out.push({
        time: bucket,
        open: b.open,
        high: b.high,
        low: b.low,
        close: b.close,
        volume: b.volume,
      });
    } else {
      if (b.high > last.high) last.high = b.high;
      if (b.low < last.low) last.low = b.low;
      last.close = b.close;
      last.volume += b.volume;
    }
  }
  return out;
}

async function fetchBinanceKlinesRaw(
  interval: string,
  params: { startTimeMs?: number; endTimeMs?: number; limit?: number }
): Promise<Candle[]> {
  const qs = new URLSearchParams({
    symbol: 'BTCUSDT',
    interval,
    limit: String(params.limit ?? 1000),
  });
  if (params.startTimeMs !== undefined) qs.set('startTime', String(params.startTimeMs));
  if (params.endTimeMs !== undefined) qs.set('endTime', String(params.endTimeMs));

  let lastErr: unknown = null;
  for (const base of BINANCE_ENDPOINTS) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    try {
      const resp = await fetch(`${base}?${qs.toString()}`, { signal: ctrl.signal });
      clearTimeout(timer);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const json = (await resp.json()) as BinanceKlineRaw[];
      return parseBinanceRows(json);
    } catch (e) {
      clearTimeout(timer);
      lastErr = e;
    }
  }
  throw lastErr ?? new Error('Failed to fetch Binance klines');
}

async function fetchBinanceMinuteDayChunk(dayStartSec: number): Promise<Candle[]> {
  const cacheKey = `BTCUSDT_1m_day_${dayStartSec}`;
  const cached = await getCachedKlines(cacheKey);
  if (cached && cached.length >= 1400) {
    return cached;
  }

  const midSec = dayStartSec + 720 * 60;
  const endSec = dayStartSec + 1440 * 60 - 1;

  const [half1, half2] = await Promise.all([
    fetchBinanceKlinesRaw('1m', {
      startTimeMs: dayStartSec * 1000,
      endTimeMs: (midSec - 1) * 1000,
      limit: 720,
    }),
    fetchBinanceKlinesRaw('1m', {
      startTimeMs: midSec * 1000,
      endTimeMs: endSec * 1000,
      limit: 720,
    }),
  ]);

  const combined = [...half1, ...half2].sort((a, b) => a.time - b.time);
  const deduped: Candle[] = [];
  for (const c of combined) {
    if (deduped.length === 0 || deduped[deduped.length - 1].time !== c.time) {
      deduped.push(c);
    }
  }

  if (deduped.length >= 1400) {
    await setCachedKlines(cacheKey, deduped);
  }
  return deduped;
}

async function fetchBinancePreWarmTimeframe(tf: Timeframe, beforeSec: number): Promise<Candle[]> {
  const bucketBefore = getBucketTime(beforeSec, tf);
  const cacheKey = `BTCUSDT_pre_${tf}_${bucketBefore}`;
  const cached = await getCachedKlines(cacheKey);
  if (cached && cached.length > 0) return cached;

  const rows = await fetchBinanceKlinesRaw(tf, {
    endTimeMs: (bucketBefore - 1) * 1000,
    limit: 260,
  });
  await setCachedKlines(cacheKey, rows);
  return rows;
}

/* ==================== DUKASCOPY PROXY FETCHER (XAUUSD / US100) ==================== */

async function fetchDukascopyProxy(
  symbol: 'XAUUSD' | 'US100',
  granularity: 'min' | 'hour' | 'day',
  year: number,
  month?: number,
  day?: number
): Promise<Candle[]> {
  const cacheKey = `DUKA_${symbol}_${granularity}_${year}_${month ?? 'x'}_${day ?? 'x'}`;
  const cached = await getCachedKlines(cacheKey);
  if (cached) {
    return cached;
  }

  const qs = new URLSearchParams({
    symbol,
    granularity,
    year: String(year),
  });
  if (month !== undefined) qs.set('month', String(month));
  if (day !== undefined) qs.set('day', String(day));

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 14000);
  try {
    const resp = await fetch(`/api/market-data?${qs.toString()}`, { signal: ctrl.signal });
    clearTimeout(timer);
    if (!resp.ok) {
      throw new Error(`Proxy HTTP ${resp.status}`);
    }
    const contentType = resp.headers.get('content-type') || '';
    if (!contentType.includes('application/json')) {
      throw new Error('Proxy unavailable (non-JSON response)');
    }
    const json = (await resp.json()) as { candles?: CompactTuple[]; error?: string };
    if (json.error) throw new Error(json.error);
    const candles = parseCompactTuples(json.candles ?? []);
    // Cache both non-empty and empty weekend/holiday days for past dates
    await setCachedKlines(cacheKey, candles);
    return candles;
  } catch (e) {
    clearTimeout(timer);
    throw e;
  }
}

async function loadDukascopyDataset(
  symbol: 'XAUUSD' | 'US100',
  startTimeSec: number,
  endTimeSec: number,
  streamStartSec: number,
  onProgress?: (pct: number, message: string) => void
): Promise<MarketDataset> {
  const isEn = typeof document !== 'undefined' && document.documentElement.lang === 'en';
  const startDateObj = new Date(streamStartSec * 1000);
  const startYear = startDateObj.getUTCFullYear();
  const startMonth = startDateObj.getUTCMonth();

  onProgress?.(
    10,
    isEn
      ? `Loading ${symbol} multi-timeframe pre-warm history (Dukascopy)...`
      : `正在加载 ${symbol} 多周期前置历史数据 (Dukascopy 机构源)...`
  );

  // 1. Fetch 3 years of daily bars for 1d & 1w pre-warm
  const dailyYears = [startYear - 2, startYear - 1, startYear].filter((y) => y >= 2016);
  // 2. Fetch 4 months of hourly bars for 1h & 4h pre-warm
  const hourlyMonths: { y: number; m: number }[] = [];
  for (let offset = 3; offset >= 0; offset--) {
    const dt = new Date(Date.UTC(startYear, startMonth - offset, 1));
    hourlyMonths.push({ y: dt.getUTCFullYear(), m: dt.getUTCMonth() });
  }
  // 3. Fetch 4 calendar days of 1m bars prior to streamStartSec for 5m & 15m pre-warm
  const preMinDays: Date[] = [];
  const streamDayFloor = Math.floor(streamStartSec / 86400) * 86400;
  for (let d = streamDayFloor - 4 * 86400; d < streamDayFloor; d += 86400) {
    const dt = new Date(d * 1000);
    // Skip Saturday UTC (always closed)
    if (dt.getUTCDay() === 6) continue;
    preMinDays.push(dt);
  }

  const [dailyChunks, hourlyChunks, preMinChunks] = await Promise.all([
    Promise.all(dailyYears.map((y) => fetchDukascopyProxy(symbol, 'day', y))),
    Promise.all(hourlyMonths.map(({ y, m }) => fetchDukascopyProxy(symbol, 'hour', y, m))),
    Promise.all(
      preMinDays.map((dt) =>
        fetchDukascopyProxy(symbol, 'min', dt.getUTCFullYear(), dt.getUTCMonth(), dt.getUTCDate())
      )
    ),
  ]);

  const rawDaily = dailyChunks
    .flat()
    .filter((b) => b.time < getBucketTime(streamStartSec, '1d'))
    .sort((a, b) => a.time - b.time);
  const rawHourly = hourlyChunks
    .flat()
    .filter((b) => b.time < getBucketTime(streamStartSec, '1h'))
    .sort((a, b) => a.time - b.time);
  const rawPreMin = preMinChunks
    .flat()
    .filter((b) => b.time < streamStartSec)
    .sort((a, b) => a.time - b.time);

  const preWarm: Record<Timeframe, Candle[]> = {
    '5m': rollupCandles(rawPreMin, '5m').slice(-260),
    '15m': rollupCandles(rawPreMin, '15m').slice(-260),
    '1h': rollupCandles(rawHourly, '1h').slice(-260),
    '4h': rollupCandles(rawHourly, '4h').slice(-260),
    '1d': rollupCandles(rawDaily, '1d').slice(-260),
    '1w': rollupCandles(rawDaily, '1w').slice(-260),
  };

  // 4. Fetch 1m bars for the full replay range [streamStartSec, endTimeSec)
  const streamEndDayCeil = Math.ceil(endTimeSec / 86400) * 86400;
  const days: Date[] = [];
  for (let d = streamDayFloor; d < streamEndDayCeil; d += 86400) {
    const dt = new Date(d * 1000);
    if (dt.getUTCDay() === 6) continue; // Saturday is always closed
    days.push(dt);
  }

  const dayChunks: Candle[][] = new Array(days.length);
  let completed = 0;
  const concurrency = 5;

  for (let i = 0; i < days.length; i += concurrency) {
    const slice = days.slice(i, i + concurrency);
    const results = await Promise.all(
      slice.map((dt) =>
        fetchDukascopyProxy(symbol, 'min', dt.getUTCFullYear(), dt.getUTCMonth(), dt.getUTCDate())
      )
    );
    for (let j = 0; j < results.length; j++) {
      dayChunks[i + j] = results[j];
      completed++;
    }
    const pct = Math.min(96, Math.round(22 + (completed / Math.max(1, days.length)) * 74));
    onProgress?.(
      pct,
      isEn
        ? `Syncing ${symbol} 1m Dukascopy feed (${completed}/${days.length} trading days)...`
        : `正在同步 ${symbol} 1m 历史明细 (${completed}/${days.length} 个交易日)...`
    );
  }

  const minuteBars = dayChunks
    .flat()
    .filter((b) => b.time >= streamStartSec && b.time < endTimeSec)
    .sort((a, b) => a.time - b.time);

  // Deduplicate timestamps if any
  const deduped: Candle[] = [];
  for (const b of minuteBars) {
    if (deduped.length === 0 || deduped[deduped.length - 1].time !== b.time) {
      deduped.push(b);
    }
  }

  if (deduped.length < 30) {
    throw new Error(`Insufficient Dukascopy bars returned for ${symbol}`);
  }

  onProgress?.(100, isEn ? 'Historical data ready' : '历史行情准备就绪');

  // Choose warmup flythrough start ~800 trading bars before startTimeSec so it glides smoothly
  const startIdx = deduped.findIndex((b) => b.time >= startTimeSec);
  const flyIdx = startIdx > 0 ? Math.max(0, startIdx - 900) : 0;
  const flythroughStartClock = deduped[flyIdx]?.time ?? streamStartSec;

  return {
    symbol,
    preWarm,
    minuteBars: deduped,
    source: 'DUKASCOPY',
    flythroughStartClock,
  };
}

/* ==================== DETERMINISTIC MULTI-ASSET FALLBACK ==================== */

function isTraditionalMarketClosedUtc(tsSec: number): boolean {
  const d = new Date(tsSec * 1000);
  const day = d.getUTCDay();
  const hour = d.getUTCHours();
  // Weekend closure: Friday 21:00 UTC through Sunday 22:00 UTC
  if (day === 5 && hour >= 21) return true;
  if (day === 6) return true;
  if (day === 0 && hour < 22) return true;
  // Daily 1h rollover maintenance: Mon–Thu 21:00–22:00 UTC
  if (day >= 1 && day <= 4 && hour === 21) return true;
  return false;
}

function getHistoricalAnchor(symbol: MarketSymbol, year: number, month: number): {
  anchor: number;
  driftBias: number;
  baseSigma: number;
} {
  if (symbol === 'XAUUSD') {
    const anchors: Record<number, number> = {
      2019: 1410,
      2020: month === 3 ? 1580 : 1850,
      2021: 1800,
      2022: month === 3 ? 1960 : 1790,
      2023: 1960,
      2024: month >= 8 ? 2560 : 2310,
      2025: 2940,
      2026: 3220,
    };
    return {
      anchor: anchors[year] ?? 2400,
      driftBias: 0.000012,
      baseSigma: 0.00048,
    };
  }
  if (symbol === 'US100') {
    const anchors: Record<number, number> = {
      2019: 7850,
      2020: month === 3 ? 8200 : 10900,
      2021: 14400,
      2022: month === 10 ? 11100 : 12600,
      2023: 14600,
      2024: month >= 7 ? 19500 : 18100,
      2025: 21500,
      2026: 23200,
    };
    return {
      anchor: anchors[year] ?? 18500,
      driftBias: 0.000018,
      baseSigma: 0.00062,
    };
  }

  let anchor = 43000;
  let driftBias = 0;
  if (year <= 2020) {
    anchor = 7900;
    driftBias = month === 3 ? -0.00018 : 0.00005;
  } else if (year === 2021) {
    anchor = 45000;
    driftBias = month === 5 ? -0.00012 : 0.00004;
  } else if (year === 2022) {
    anchor = 20800;
    driftBias = month === 11 ? -0.00014 : -0.00003;
  } else if (year === 2023) {
    anchor = 28500;
  } else if (year === 2024) {
    anchor = month >= 8 ? 62500 : 48500;
  } else if (year === 2025) {
    anchor = 94500;
  } else {
    anchor = 104500;
  }
  return { anchor, driftBias, baseSigma: 0.0011 };
}

/**
 * Deterministic realistic offline fallback dataset generator (used ONLY if offline/sandboxed or
 * when running pure Vite dev server without Vercel /api/market-data serverless proxy).
 * For XAUUSD & US100, simulates true Mon–Fri market hours, daily 1h rollover, and Monday opening gaps!
 */
function buildSyntheticFallbackDataset(
  symbol: MarketSymbol,
  startTimeSec: number,
  endTimeSec: number,
  streamStartSec: number
): MarketDataset {
  const spec = getAssetSpec(symbol);
  const year = new Date(startTimeSec * 1000).getUTCFullYear();
  const month = new Date(startTimeSec * 1000).getUTCMonth() + 1;
  const { anchor, driftBias, baseSigma } = getHistoricalAnchor(symbol, year, month);

  const symSalt = symbol === 'XAUUSD' ? 0x51a3f2 : symbol === 'US100' ? 0x7c9b11 : 0x9e3779b9;
  let seed = (streamStartSec ^ symSalt) >>> 0;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0xffffffff;
  };
  const randNorm = () => (nextRand() + nextRand() + nextRand() - 1.5) * 1.15;

  const preWarm = {} as Record<Timeframe, Candle[]>;
  for (const tf of ALL_TIMEFRAMES) {
    const step = TIMEFRAME_SECONDS[tf];
    const endBucket = getBucketTime(streamStartSec, tf);
    const bars: Candle[] = [];
    let p = anchor * 0.92;
    for (let i = 240; i >= 1; i--) {
      const t = endBucket - i * step;
      if (!spec.is24x7 && step <= 14400 && isTraditionalMarketClosedUtc(t)) continue;
      const volScale = Math.sqrt(step / 60) * baseSigma * 1.2;
      const ret = randNorm() * volScale + 0.00025;
      const open = roundAssetPrice(p, symbol);
      const close = roundAssetPrice(Math.max(anchor * 0.25, open * (1 + ret)), symbol);
      const wickUp = Math.abs(randNorm()) * volScale * 0.65;
      const wickDn = Math.abs(randNorm()) * volScale * 0.65;
      const high = roundAssetPrice(Math.max(open, close) * (1 + wickUp), symbol);
      const low = roundAssetPrice(Math.min(open, close) * (1 - wickDn), symbol);
      const volume = Number(((35 + nextRand() * 120) * (step / 60)).toFixed(2));
      bars.push({ time: t, open, high, low, close, volume });
      p = close;
    }
    preWarm[tf] = bars;
  }

  let price = preWarm['5m'][preWarm['5m'].length - 1]?.close ?? anchor;
  const minuteBars: Candle[] = [];
  let prevBarTime = -1;

  for (let t = streamStartSec; t < endTimeSec; t += 60) {
    if (!spec.is24x7 && isTraditionalMarketClosedUtc(t)) {
      continue;
    }

    // Inject realistic Monday open gap after a weekend closure (>= 12h gap)
    if (!spec.is24x7 && prevBarTime > 0 && t - prevBarTime >= 12 * 3600) {
      const gapDir = nextRand() < 0.5 ? -1 : 1;
      const gapMag = (symbol === 'XAUUSD' ? 0.0055 : 0.0075) * (0.6 + nextRand() * 1.3);
      price = roundAssetPrice(Math.max(anchor * 0.25, price * (1 + gapDir * gapMag)), symbol);
    }

    const wave = Math.sin(t / 21600) * (baseSigma * 0.07);
    const isBurst = nextRand() < 0.032;
    const sigma = isBurst ? baseSigma * 3.4 : baseSigma;
    const ret = randNorm() * sigma + driftBias + wave;
    const open = roundAssetPrice(price, symbol);
    const close = roundAssetPrice(Math.max(anchor * 0.25, open * (1 + ret)), symbol);
    const high = roundAssetPrice(
      Math.max(open, close) * (1 + Math.abs(randNorm()) * sigma * 0.65),
      symbol
    );
    const low = roundAssetPrice(
      Math.min(open, close) * (1 - Math.abs(randNorm()) * sigma * 0.65),
      symbol
    );
    const volume = Number(((isBurst ? 160 : 26) * (0.5 + nextRand() * 1.4)).toFixed(2));
    minuteBars.push({ time: t, open, high, low, close, volume });
    price = close;
    prevBarTime = t;
  }

  const startIdx = minuteBars.findIndex((b) => b.time >= startTimeSec);
  const flyIdx = startIdx > 0 ? Math.max(0, startIdx - 900) : 0;
  const flythroughStartClock =
    minuteBars[flyIdx]?.time ?? Math.max(streamStartSec + 3600, startTimeSec - 36 * 3600);

  return {
    symbol,
    preWarm,
    minuteBars,
    source: 'SYNTHETIC_FALLBACK',
    flythroughStartClock,
  };
}

export async function loadMarketDataset(
  startTimeSec: number,
  endTimeSec: number,
  onProgress?: (pct: number, message: string) => void,
  symbol: MarketSymbol = 'BTCUSDT'
): Promise<MarketDataset> {
  const spec = getAssetSpec(symbol);
  const weekFloor = getBucketTime(startTimeSec, '1w');
  const priorDays = spec.is24x7 ? 2 : 4;
  const daysPrior = Math.floor((startTimeSec - priorDays * 86400) / 86400) * 86400;
  const streamStartSec = Math.min(weekFloor, daysPrior);
  const streamEndDayCeil = Math.ceil(endTimeSec / 86400) * 86400;

  const isEn = typeof document !== 'undefined' && document.documentElement.lang === 'en';

  // Gold / Nasdaq also read 4 days of 1m bars before the stream to pre-warm 5m & 15m charts
  const firstMinuteSec = spec.is24x7 ? streamStartSec : streamStartSec - 4 * 86400;
  const offlineError = offlineCoverageError(
    OFFLINE_MANIFEST,
    symbol,
    firstMinuteSec,
    endTimeSec,
    isEn
  );
  if (offlineError) throw new Error(offlineError);

  if (symbol === 'XAUUSD' || symbol === 'US100') {
    try {
      return await loadDukascopyDataset(
        symbol,
        startTimeSec,
        endTimeSec,
        streamStartSec,
        onProgress
      );
    } catch (err) {
      if (OFFLINE_MANIFEST) throw err; // never train on synthetic data in offline mode
      console.warn(`Dukascopy proxy fallback for ${symbol}:`, err);
      onProgress?.(
        100,
        isEn
          ? `${symbol} proxy offline — switched to local calibrated feed (with Mon–Fri hours & weekend gaps)`
          : `${symbol} 代理暂不可达，已切换至本地高拟真源（含真实周末休市与周一跳空）`
      );
      return buildSyntheticFallbackDataset(symbol, startTimeSec, endTimeSec, streamStartSec);
    }
  }

  try {
    onProgress?.(
      8,
      isEn
        ? 'Loading multi-timeframe pre-warm bars (240+ candles)...'
        : '正在加载多周期前置历史 K 线 (240+ 根预热数据)...'
    );
    const preWarmEntries = await Promise.all(
      ALL_TIMEFRAMES.map(async (tf) => {
        const bars = await fetchBinancePreWarmTimeframe(tf, streamStartSec);
        return [tf, bars] as const;
      })
    );
    const preWarm = Object.fromEntries(preWarmEntries) as Record<Timeframe, Candle[]>;

    const days: number[] = [];
    for (let d = Math.floor(streamStartSec / 86400) * 86400; d < streamEndDayCeil; d += 86400) {
      days.push(d);
    }

    const dayChunks: Candle[][] = new Array(days.length);
    let completed = 0;
    const concurrency = 5;

    for (let i = 0; i < days.length; i += concurrency) {
      const slice = days.slice(i, i + concurrency);
      const results = await Promise.all(slice.map((d) => fetchBinanceMinuteDayChunk(d)));
      for (let j = 0; j < results.length; j++) {
        dayChunks[i + j] = results[j];
        completed++;
      }
      const pct = Math.min(96, Math.round(15 + (completed / days.length) * 80));
      onProgress?.(
        pct,
        isEn
          ? `Syncing Binance 1m history (${completed}/${days.length} days)...`
          : `正在同步 Binance 1m 历史明细 (${completed}/${days.length} 天)...`
      );
    }

    const minuteBars = dayChunks
      .flat()
      .filter((b) => b.time >= streamStartSec && b.time < endTimeSec)
      .sort((a, b) => a.time - b.time);

    if (minuteBars.length === 0) {
      throw new Error('Empty minute bars range');
    }

    onProgress?.(100, isEn ? 'Historical data ready' : '历史行情准备就绪');
    const flythroughStartClock = Math.max(streamStartSec + 3600, startTimeSec - 36 * 3600);

    return {
      symbol: 'BTCUSDT',
      preWarm,
      minuteBars,
      source: 'BINANCE',
      flythroughStartClock,
    };
  } catch (err) {
    if (OFFLINE_MANIFEST) throw err;
    console.warn('Falling back to offline historical simulation engine:', err);
    onProgress?.(
      100,
      isEn
        ? 'Network limited — switched to local calibrated historical feed'
        : '网络受限，已切换至本地高拟真历史行情源'
    );
    return buildSyntheticFallbackDataset('BTCUSDT', startTimeSec, endTimeSec, streamStartSec);
  }
}
