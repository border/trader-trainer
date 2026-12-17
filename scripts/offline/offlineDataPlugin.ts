// 离线模式的 Vite 插件：用 market-data.local/ 里的数据代替 /api/market-data 和 Binance K 线接口。
// 只在 `npm run dev:offline`（vite --mode offline）时启用。
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import type { Plugin } from 'vite';
import type { OfflineManifest, SymbolCoverage } from '../../src/data/offlineMode';
import { getBucketTime } from '../../src/engine/aggregator';
import type { MarketSymbol, Timeframe } from '../../src/types/trading';

type Row = [number, number, number, number, number, number];
type Unit = 'min' | 'hour' | 'day';

export interface OfflineResponse {
  status: number;
  body: unknown;
}

const DAY_MS = 86400_000;
const MAX_KLINES = 1000;
/** 各周期从哪种文件合成 */
const SOURCE_UNIT: Record<Timeframe, Unit> = {
  '5m': 'min',
  '15m': 'min',
  '1h': 'hour',
  '4h': 'hour',
  '1d': 'day',
  '1w': 'day',
};

const fail = (status: number, error: string): OfflineResponse => ({ status, body: { error } });

export function readManifest(root: string): OfflineManifest {
  const path = join(root, 'manifest.json');
  if (!existsSync(path)) {
    throw new Error(
      `找不到离线数据 ${path}，请先运行：~/venv/bin/python scripts/offline/prepare_data.py`
    );
  }
  return JSON.parse(readFileSync(path, 'utf8')) as OfflineManifest;
}

function readRows(root: string, symbol: string, unit: Unit, name: string): Row[] {
  const path = join(root, symbol, unit, `${name}.json.gz`);
  return existsSync(path) ? (JSON.parse(gunzipSync(readFileSync(path)).toString()) as Row[]) : [];
}

function fileName(unit: Unit, ms: number): string {
  const iso = new Date(ms).toISOString();
  return iso.slice(0, unit === 'min' ? 10 : unit === 'hour' ? 7 : 4);
}

/** 上一个文件所覆盖时段内的某个时刻 */
function previousFileMs(unit: Unit, ms: number): number {
  const d = new Date(ms);
  if (unit === 'min') return ms - DAY_MS;
  if (unit === 'hour') return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 0);
  return Date.UTC(d.getUTCFullYear() - 1, 11, 31);
}

function intParam(params: URLSearchParams, key: string, min: number, max: number): number | null {
  const value = Number(params.get(key) ?? NaN);
  return Number.isInteger(value) && value >= min && value <= max ? value : null;
}

function marketData(
  root: string,
  symbol: string,
  coverage: SymbolCoverage,
  params: URLSearchParams
): OfflineResponse {
  const unit = params.get('granularity') ?? 'min';
  if (unit !== 'min' && unit !== 'hour' && unit !== 'day') return fail(400, 'Invalid granularity.');
  const year = intParam(params, 'year', 2000, 2100);
  const month = unit === 'day' ? 0 : intParam(params, 'month', 0, 11);
  const day = unit === 'min' ? intParam(params, 'day', 1, 31) : 1;
  if (year === null || month === null || day === null) return fail(400, 'Invalid date.');

  const name = fileName(unit, Date.UTC(year, month, day));
  if (
    unit === 'min' &&
    (name < coverage.start || name > coverage.end || coverage.missingDays.includes(name))
  ) {
    return fail(404, `No offline data for ${symbol} on ${name}.`);
  }
  return { status: 200, body: { candles: readRows(root, symbol, unit, name) } };
}

function mergeInto(bars: Row[], tf: Timeframe): Row[] {
  const out: Row[] = [];
  for (const [time, open, high, low, close, volume] of bars) {
    const bucket = getBucketTime(time, tf);
    const last = out[out.length - 1];
    if (last && last[0] === bucket) {
      out[out.length - 1] = [
        bucket,
        last[1],
        Math.max(last[2], high),
        Math.min(last[3], low),
        close,
        last[5] + volume,
      ];
    } else {
      out.push([bucket, open, high, low, close, volume]);
    }
  }
  return out;
}

/** 从 endMs 往前逐个文件读取，直到凑够 limit 根 */
function latestBars(
  root: string,
  symbol: string,
  coverage: SymbolCoverage,
  tf: Timeframe,
  endMs: number,
  limit: number
): Row[] {
  const unit = SOURCE_UNIT[tf];
  const firstFile = fileName(unit, Date.parse(coverage.start));
  let rows: Row[] = [];
  let bars: Row[] = [];
  for (let ms = endMs; fileName(unit, ms) >= firstFile; ms = previousFileMs(unit, ms)) {
    const chunk = readRows(root, symbol, unit, fileName(unit, ms));
    rows = [...chunk.filter((r) => r[0] * 1000 <= endMs), ...rows];
    bars = mergeInto(rows, tf);
    // 多取一根，保证最早那根不是被文件边界截断的
    if (bars.length > limit) break;
  }
  return bars.slice(-limit);
}

function klines(
  root: string,
  symbol: string,
  coverage: SymbolCoverage,
  params: URLSearchParams
): OfflineResponse {
  const interval = params.get('interval') ?? '';
  const limit = intParam(params, 'limit', 1, MAX_KLINES);
  const endMs = intParam(params, 'endTime', 0, Number.MAX_SAFE_INTEGER);
  if (limit === null || endMs === null || endMs > 8.64e15) return fail(400, 'Invalid range.');

  let rows: Row[];
  if (interval === '1m') {
    const startMs = intParam(params, 'startTime', 0, endMs);
    if (startMs === null || endMs - startMs > 2 * DAY_MS) return fail(400, 'Invalid range.');
    rows = [];
    for (let ms = Math.floor(startMs / DAY_MS) * DAY_MS; ms <= endMs; ms += DAY_MS) {
      rows = [...rows, ...readRows(root, symbol, 'min', fileName('min', ms))];
    }
    rows = rows.filter((r) => r[0] * 1000 >= startMs && r[0] * 1000 <= endMs).slice(0, limit);
  } else if (interval in SOURCE_UNIT) {
    rows = latestBars(root, symbol, coverage, interval as Timeframe, endMs, limit);
  } else {
    return fail(400, 'Invalid interval.');
  }
  return {
    status: 200,
    body: rows.map(([time, ...values]) => [time * 1000, ...values.map(String)]),
  };
}

/** 返回 null 表示不是离线数据接口，交给 Vite 处理 */
export function handleOfflineRequest(
  root: string,
  manifest: OfflineManifest,
  url: string
): OfflineResponse | null {
  const { pathname, searchParams } = new URL(url, 'http://localhost');
  const handler =
    pathname === '/api/market-data' ? marketData : pathname === '/api/offline/klines' ? klines : null;
  if (!handler) return null;
  const symbol = searchParams.get('symbol') ?? '';
  // 只接受清单里有的标的，避免用参数拼出任意路径
  const coverage = Object.hasOwn(manifest, symbol) ? manifest[symbol as MarketSymbol] : undefined;
  if (!coverage) return fail(404, `No offline data for ${symbol}.`);
  return handler(root, symbol, coverage, searchParams);
}

export function offlineDataPlugin(root: string): Plugin {
  const manifest = readManifest(root);
  return {
    name: 'trader-trainer-offline-data',
    config: () => ({
      define: { 'import.meta.env.VITE_OFFLINE_MANIFEST': JSON.stringify(JSON.stringify(manifest)) },
    }),
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        try {
          const result = handleOfflineRequest(root, manifest, req.url ?? '/');
          if (!result) return next();
          res.statusCode = result.status;
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.setHeader('Cache-Control', 'no-store');
          res.end(JSON.stringify(result.body));
        } catch (err) {
          next(err);
        }
      });
    },
  };
}
