import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  capLatestDayMs,
  findMissingDays,
  offlineCoverageError,
} from '../../src/data/offlineMode';
import { handleOfflineRequest, readManifest } from './offlineDataPlugin';

type Row = [number, number, number, number, number, number];

const utc = (iso: string) => Date.parse(iso) / 1000;
const coverage = { start: '2024-01-02', end: '2024-01-10', missingDays: ['2024-01-05'] };
let root = '';

function save(path: string, rows: Row[]) {
  mkdirSync(join(root, path, '..'), { recursive: true });
  writeFileSync(join(root, path), gzipSync(JSON.stringify(rows)));
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'offline-'));
  const minuteDay = (day: string): Row[] =>
    Array.from({ length: 1440 }, (_, i) => [utc(`${day}T00:00:00Z`) + i * 60, i, i + 2, i - 2, i + 1, 1]);
  for (const symbol of ['XAUUSD', 'BTCUSDT']) {
    save(`${symbol}/min/2024-01-02.json.gz`, minuteDay('2024-01-02'));
    save(`${symbol}/min/2024-01-03.json.gz`, minuteDay('2024-01-03'));
    save(`${symbol}/hour/2023-12.json.gz`, [[utc('2023-12-31T23:00:00Z'), 1, 1, 1, 1, 1]]);
    save(`${symbol}/hour/2024-01.json.gz`, [
      [utc('2024-01-02T00:00:00Z'), 1, 5, 0, 2, 1],
      [utc('2024-01-02T01:00:00Z'), 2, 6, 1, 3, 1],
    ]);
    save(`${symbol}/day/2024.json.gz`, [[utc('2024-01-02T00:00:00Z'), 1, 6, 0, 3, 2]]);
  }
  writeFileSync(join(root, 'manifest.json'), JSON.stringify({ XAUUSD: coverage, BTCUSDT: { ...coverage, start: '2023-12-31' } }));
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

const get = (url: string) => handleOfflineRequest(root, readManifest(root), url);

describe('offline market-data endpoint', () => {
  it('returns the minute candles of one day in the proxy format (month is 0-based)', () => {
    const res = get('/api/market-data?symbol=XAUUSD&granularity=min&year=2024&month=0&day=2');
    expect(res?.status).toBe(200);
    const body = res?.body as { candles: Row[] };
    expect(body.candles).toHaveLength(1440);
    expect(body.candles[0][0]).toBe(utc('2024-01-02T00:00:00Z'));
  });

  it('returns hour and day files', () => {
    const hour = get('/api/market-data?symbol=XAUUSD&granularity=hour&year=2024&month=0');
    const day = get('/api/market-data?symbol=XAUUSD&granularity=day&year=2024');
    expect((hour?.body as { candles: Row[] }).candles).toHaveLength(2);
    expect((day?.body as { candles: Row[] }).candles).toHaveLength(1);
  });

  it('returns an empty list for a closed day inside coverage', () => {
    const res = get('/api/market-data?symbol=XAUUSD&granularity=min&year=2024&month=0&day=6');
    expect(res).toEqual({ status: 200, body: { candles: [] } });
  });

  it('fails for a known missing day and for an unprepared symbol', () => {
    expect(get('/api/market-data?symbol=XAUUSD&granularity=min&year=2024&month=0&day=5')?.status).toBe(404);
    expect(get('/api/market-data?symbol=US100&granularity=day&year=2024')?.status).toBe(404);
  });

  it('rejects malformed parameters instead of touching the file system', () => {
    expect(get('/api/market-data?symbol=../x&granularity=day&year=2024')?.status).toBe(404);
    expect(get('/api/market-data?symbol=XAUUSD&granularity=day&year=../../x')?.status).toBe(400);
  });

  it('ignores unrelated urls', () => {
    expect(get('/src/main.tsx')).toBeNull();
    expect(get('/api/leaderboard?limit=1')).toBeNull();
  });
});

describe('offline Binance klines endpoint', () => {
  const klines = (q: string) =>
    get(`/api/offline/klines?symbol=BTCUSDT&${q}`)?.body as [number, ...string[]][];

  it('returns 1m rows between startTime and endTime in Binance format', () => {
    const start = utc('2024-01-02T12:00:00Z') * 1000;
    const rows = klines(`interval=1m&startTime=${start}&endTime=${start + 720 * 60000 - 1}&limit=720`);
    expect(rows).toHaveLength(720);
    expect(rows[0]).toEqual([start, '720', '722', '718', '721', '1']);
  });

  it('rolls minutes up into the latest closed 5m bars before endTime', () => {
    const end = utc('2024-01-03T00:10:00Z') * 1000 - 1;
    const rows = klines(`interval=5m&endTime=${end}&limit=3`);
    expect(rows.map((r) => r[0] / 1000)).toEqual([
      utc('2024-01-02T23:55:00Z'),
      utc('2024-01-03T00:00:00Z'),
      utc('2024-01-03T00:05:00Z'),
    ]);
    expect(rows[2]).toEqual([utc('2024-01-03T00:05:00Z') * 1000, '5', '11', '3', '10', '5']);
  });

  it('crosses month files for hourly bars and year files for weekly bars', () => {
    const end = utc('2024-01-02T02:00:00Z') * 1000 - 1;
    expect(klines(`interval=1h&endTime=${end}&limit=260`)).toHaveLength(3);
    const week = klines(`interval=1w&endTime=${utc('2024-01-08T00:00:00Z') * 1000 - 1}&limit=260`);
    expect(week[0][0] / 1000).toBe(utc('2024-01-01T00:00:00Z'));
  });

  it('rejects an unknown interval', () => {
    expect(get('/api/offline/klines?symbol=BTCUSDT&interval=7m&endTime=1&limit=1')?.status).toBe(400);
  });
});

describe('offline coverage', () => {
  it('explains how to prepare data when the manifest is missing', () => {
    expect(() => readManifest(join(root, 'nope'))).toThrow(/prepare_data\.py/);
  });

  it('lists missing days inside the requested range', () => {
    expect(findMissingDays(coverage, utc('2024-01-03T00:00:00Z'), utc('2024-01-05T00:00:00Z'))).toEqual([]);
    expect(findMissingDays(coverage, utc('2024-01-04T00:00:00Z'), utc('2024-01-06T00:00:00Z'))).toEqual(['2024-01-05']);
    expect(findMissingDays(coverage, utc('2024-01-10T00:00:00Z'), utc('2024-01-12T00:00:00Z'))).toEqual(['2024-01-11']);
    expect(findMissingDays(coverage, utc('2024-01-01T00:00:00Z'), utc('2024-01-03T00:00:00Z'))).toEqual(['2024-01-01']);
  });

  it('builds a bilingual message and stays silent when data is complete', () => {
    const range = [utc('2024-01-04T00:00:00Z'), utc('2024-01-06T00:00:00Z')] as const;
    expect(offlineCoverageError({ XAUUSD: coverage }, 'XAUUSD', ...range, false)).toContain('2024-01-05');
    expect(offlineCoverageError({ XAUUSD: coverage }, 'XAUUSD', ...range, true)).toMatch(/missing.*2024-01-05/i);
    expect(offlineCoverageError({}, 'US100', ...range, false)).toContain('US100');
    expect(offlineCoverageError({ XAUUSD: coverage }, 'XAUUSD', range[0], range[0] + 60, false)).toBeNull();
    expect(offlineCoverageError(null, 'US100', ...range, false)).toBeNull();
  });

  it('caps the random range at the last local day only in offline mode', () => {
    const cap = Date.UTC(2026, 11, 10);
    expect(capLatestDayMs({ XAUUSD: coverage }, 'XAUUSD', cap)).toBe(Date.UTC(2024, 0, 10));
    expect(capLatestDayMs(null, 'XAUUSD', cap)).toBe(cap);
  });
});
