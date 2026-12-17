import { afterEach, describe, expect, it, vi } from 'vitest';

const utc = (day: string) => Date.parse(`${day}T00:00:00Z`) / 1000;

async function loadWith(manifest: object | null, start: string, end: string) {
  vi.resetModules();
  vi.stubEnv('VITE_OFFLINE_MANIFEST', manifest ? JSON.stringify(manifest) : '');
  const { loadMarketDataset } = await import('../../src/data/binanceService');
  return loadMarketDataset(utc(start), utc(end), undefined, 'XAUUSD');
}

const manifest = (missingDays: string[]) => ({
  XAUUSD: { start: '2016-01-03', end: '2026-10-23', missingDays },
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('loadMarketDataset in offline mode', () => {
  it('names missing days in the 4-day pre-warm window before requesting anything', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    // 回放数据从 2023-08-03 起，预热要读 07-30 至 08-02
    await expect(loadWith(manifest(['2023-07-31']), '2023-08-07', '2023-08-09')).rejects.toThrow(
      '2023-07-31'
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects instead of falling back to synthetic data', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('offline')));
    await expect(loadWith(manifest([]), '2024-07-15', '2024-07-17')).rejects.toThrow('offline');
  });

  it('keeps the synthetic fallback outside offline mode', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('offline')));
    const ds = await loadWith(null, '2024-07-15', '2024-07-17');
    expect(ds.source).toBe('SYNTHETIC_FALLBACK');
  });
});
