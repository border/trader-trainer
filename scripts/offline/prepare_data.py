#!/usr/bin/env python3
"""准备离线训练数据，输出到仓库根目录的 market-data.local/（不提交）。

用法：~/venv/bin/python scripts/offline/prepare_data.py [--symbols XAUUSD US100 BTCUSDT]
可以中断后重跑，已下载的文件不会重复下载。数据来源见 scripts/README.md。
"""
from __future__ import annotations

import argparse
import datetime as dt
import gzip
import io
import json
import lzma
import os
import shutil
import sys
import time
import urllib.error
import urllib.request
import zipfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Callable

import numpy as np
import pandas as pd

REPO = Path(__file__).resolve().parents[2]
OUT = REPO / 'market-data.local'
SMC_CACHE = Path(os.environ.get(
    'SMC_CACHE', '~/Documents/Claude/Projects/SMCTrading/smc-quant/cache')).expanduser()

FIRST_YEAR = 2016  # 应用最早从 2019 年开始，日线预热还要往前取几年
COLUMNS = ['open', 'high', 'low', 'close', 'volume']
DAY = '%Y-%m-%d'
GAP_MINUTES = 10  # 更短的间隔可能只是没有成交
ROLLOVER_MINUTES = 80  # 纽约 17:00 起的每日维护约 1 小时
WEEKEND_MINUTES = 720  # 达到 12 小时算休市，与 WEEKEND_GAP_SECONDS 一致
GOLD_GAP_RANGE = ('2023-02-01', '2023-08-01')  # HistData 已知缺口时段
GOLD_EXTRA_GAP_DAYS = ['2025-10-21']  # 时段之外的零星缺口
GOLD_PRICE_DIVISOR = 1000
HISTDATA_LATE_SINCE = 2019  # HistData 从这一年起才有夏令时错位
RETRY_DELAYS = (5, 15, 30, 60)
BINANCE_BASE = 'https://data.binance.vision/data/spot'
DUKASCOPY_BASE = 'https://datafeed.dukascopy.com/datafeed'


# ---------- 解析与校正 ----------

def fix_histdata_clock(bars: pd.DataFrame) -> pd.DataFrame:
    """2019 年起，美欧夏令时不同步的几周 HistData 偏早 1 小时，这里加回来。依据见设计文档。"""
    naive = bars.index.tz_localize(None)
    london = bars.index.tz_convert('Europe/London').tz_localize(None) - naive
    new_york = bars.index.tz_convert('America/New_York').tz_localize(None) - naive
    late = ((london - new_york) == np.timedelta64(4, 'h')) & (bars.index.year >= HISTDATA_LATE_SINCE)
    index = bars.index.where(~late, bars.index + np.timedelta64(1, 'h'))
    return bars.set_axis(index, axis=0).sort_index()


def parse_bi5(blob: bytes, day: str, divisor: int) -> pd.DataFrame:
    kind = np.dtype([('sec', '>u4'), ('open', '>u4'), ('close', '>u4'),
                     ('low', '>u4'), ('high', '>u4'), ('volume', '>f4')])
    rows = np.frombuffer(lzma.decompress(blob), dtype=kind)
    rows = rows[rows['volume'] > 0]
    index = pd.Timestamp(day, tz='UTC') + pd.to_timedelta(rows['sec'].astype('int64'), unit='s')
    data = {c: rows[c].astype('float64') / divisor for c in COLUMNS[:4]}
    return pd.DataFrame({**data, 'volume': rows['volume'].astype('float64').round(6)},
                        index=pd.DatetimeIndex(index, name='ts'))


def parse_binance_zip(blob: bytes) -> pd.DataFrame:
    with zipfile.ZipFile(io.BytesIO(blob)) as archive:
        raw = pd.read_csv(archive.open(archive.namelist()[0]), header=None, usecols=range(6))
    stamp = raw[0].astype('int64')
    millis = stamp.where(stamp < 10**14, stamp // 1000)  # 2025 年起官方改用微秒
    index = pd.DatetimeIndex(pd.to_datetime(millis, unit='ms', utc=True), name='ts')
    return pd.DataFrame(raw[[1, 2, 3, 4, 5]].to_numpy(dtype='float64'), index=index, columns=COLUMNS)


# ---------- 合并与缺口 ----------

def combine(primary: pd.DataFrame, backup: pd.DataFrame) -> pd.DataFrame:
    """primary 的起止范围内只用 primary，范围外用 backup。"""
    outside = (backup.index < primary.index[0]) | (backup.index > primary.index[-1])
    return pd.concat([backup[outside], primary]).sort_index()


def gap_days(bars: pd.DataFrame) -> list[str]:
    """盘中缺口涉及的日期，不含周末休市和纽约 17:00 的每日维护。"""
    minutes = bars.index.to_series().diff().dt.total_seconds() / 60
    hit = minutes[(minutes > GAP_MINUTES) & (minutes < WEEKEND_MINUTES)]
    starts = hit.index - pd.to_timedelta(hit.to_numpy(), unit='min')
    new_york = starts.tz_convert('America/New_York').strftime('%H:%M')
    rollover = (new_york >= '16:45') & (new_york <= '17:15') & (hit.to_numpy() <= ROLLOVER_MINUTES)
    return sorted({t.strftime(DAY) for t in [*starts[~rollover], *hit.index[~rollover]]})


def days_without_bars(bars: pd.DataFrame) -> list[str]:
    present = set(bars.index.strftime(DAY).unique())
    every = pd.date_range(bars.index[0].normalize(), bars.index[-1].normalize(), freq='D')
    return [d for d in every.strftime(DAY) if d not in present]


def replace_days(bars: pd.DataFrame, days: dict[str, pd.DataFrame]) -> pd.DataFrame:
    keep = ~bars.index.strftime(DAY).isin(list(days))
    return pd.concat([bars[keep], *days.values()]).sort_index()


def rollup(bars: pd.DataFrame, unit: str) -> pd.DataFrame:
    return bars.groupby(bars.index.floor(unit)).agg(
        {'open': 'first', 'high': 'max', 'low': 'min', 'close': 'last', 'volume': 'sum'})


# ---------- 下载 ----------

def http_get(url: str) -> bytes:
    request = urllib.request.Request(url, headers={'User-Agent': 'Mozilla/5.0'})
    with urllib.request.urlopen(request, timeout=40) as response:
        return response.read()


def fetch(url: str, target: Path, opener: Callable[[str], bytes] = http_get,
          sleep: Callable[[float], None] = time.sleep) -> bytes | None:
    """下载并缓存；文件不存在（404）或重试用尽时返回 None。"""
    if target.exists():
        return target.read_bytes()
    for delay in (*RETRY_DELAYS, None):
        try:
            blob = opener(url)
        except urllib.error.HTTPError as err:
            if err.code == 404:
                return None
            reason = f'HTTP {err.code}'
        except OSError as err:
            reason = str(err)
        else:
            target.parent.mkdir(parents=True, exist_ok=True)
            partial = target.with_name(target.name + '.part')
            partial.write_bytes(blob)
            partial.rename(target)
            return blob
        if delay is not None:
            sleep(delay)
    print(f'  下载失败：{url}（{reason}）', file=sys.stderr)
    return None


# ---------- 各标的 ----------

def read_years(folder: Path) -> pd.DataFrame:
    files = [p for p in sorted(folder.glob('ohlcv_1m_*.parquet'))
             if int(p.stem.rsplit('_', 1)[1]) >= FIRST_YEAR]
    if not files:
        raise SystemExit(f'错误：{folder} 下没有 1 分钟 parquet，请检查 SMC_CACHE')
    bars = pd.concat([pd.read_parquet(p) for p in files]).set_index('ts')
    return bars.assign(volume=bars['volume'] if 'volume' in bars else 0.0)[COLUMNS].sort_index()


def load_us100() -> tuple[pd.DataFrame, list[str]]:
    backup = fix_histdata_clock(read_years(SMC_CACHE / 'histdata/NSXUSD'))
    return combine(read_years(SMC_CACHE / 'dukascopy/NQ'), backup), []


def load_xauusd() -> tuple[pd.DataFrame, list[str]]:
    bars = fix_histdata_clock(read_years(SMC_CACHE / 'histdata/XAUUSD'))
    start, end = GOLD_GAP_RANGE
    broken = gap_days(bars[(bars.index >= start) & (bars.index < end)]) + GOLD_EXTRA_GAP_DAYS
    print(f'  黄金有缺口的日期 {len(broken)} 天，从 Dukascopy 补')
    filled: dict[str, pd.DataFrame] = {}
    for n, day in enumerate(broken, 1):
        y, m, d = day.split('-')
        url = f'{DUKASCOPY_BASE}/XAUUSD/{y}/{int(m) - 1:02d}/{d}/BID_candles_min_1.bi5'
        blob = fetch(url, OUT / f'raw/dukascopy/XAUUSD-{day}.bi5')
        if blob:
            filled[day] = parse_bi5(blob, day, GOLD_PRICE_DIVISOR)
        if n % 10 == 0:
            print(f'  {n}/{len(broken)}，成功 {len(filled)}', flush=True)
    return replace_days(bars, filled), [d for d in broken if d not in filled]


def binance_files(today: dt.date) -> list[str]:
    months = pd.period_range('2017-08', today.strftime('%Y-%m'), freq='M')[:-1]
    days = [today.replace(day=n) for n in range(1, today.day)]
    return ([f'monthly/klines/BTCUSDT/1m/BTCUSDT-1m-{m}.zip' for m in months]
            + [f'daily/klines/BTCUSDT/1m/BTCUSDT-1m-{d}.zip' for d in days])


def load_btcusdt() -> tuple[pd.DataFrame, list[str]]:
    files = binance_files(dt.datetime.now(dt.timezone.utc).date())
    print(f'  Binance 历史包 {len(files)} 个')
    with ThreadPoolExecutor(4) as pool:
        blobs = list(pool.map(
            lambda f: fetch(f'{BINANCE_BASE}/{f}', OUT / 'raw/binance' / Path(f).name), files))
    bars = pd.concat([parse_binance_zip(b) for b in blobs if b]).sort_index()
    bars = bars[~bars.index.duplicated()]
    return bars, days_without_bars(bars)


LOADERS = {'XAUUSD': load_xauusd, 'US100': load_us100, 'BTCUSDT': load_btcusdt}


# ---------- 导出 ----------

def write_groups(folder: Path, bars: pd.DataFrame, name_format: str) -> None:
    folder.mkdir(parents=True)
    seconds = bars.index.as_unit('s').asi8
    values = bars[COLUMNS].round(8).to_numpy()
    names = bars.index.strftime(name_format).to_numpy()
    cuts = np.flatnonzero(names[1:] != names[:-1]) + 1
    for lo, hi in zip([0, *cuts], [*cuts, len(bars)]):
        rows = [[int(t), *v] for t, v in zip(seconds[lo:hi], values[lo:hi].tolist())]
        body = json.dumps(rows, separators=(',', ':')).encode()
        (folder / f'{names[lo]}.json.gz').write_bytes(gzip.compress(body, 6, mtime=0))


def export_symbol(out: Path, symbol: str, bars: pd.DataFrame, missing_days: list[str]) -> dict:
    """先写到临时目录再整体替换，中断不会留下新旧混杂的数据。"""
    staging, final = out / f'{symbol}.tmp', out / symbol
    shutil.rmtree(staging, ignore_errors=True)
    write_groups(staging / 'min', bars, DAY)
    write_groups(staging / 'hour', rollup(bars, 'h'), '%Y-%m')
    write_groups(staging / 'day', rollup(bars, 'D'), '%Y')
    shutil.rmtree(final, ignore_errors=True)
    staging.rename(final)
    return {'start': bars.index[0].strftime(DAY), 'end': bars.index[-1].strftime(DAY),
            'missingDays': missing_days}


def main() -> None:
    parser = argparse.ArgumentParser(description='准备离线训练数据')
    parser.add_argument('--symbols', nargs='+', choices=list(LOADERS), default=list(LOADERS))
    symbols = parser.parse_args().symbols
    manifest_path = OUT / 'manifest.json'
    manifest = json.loads(manifest_path.read_text()) if manifest_path.exists() else {}
    for symbol in symbols:
        print(f'== {symbol}', flush=True)
        bars, missing = LOADERS[symbol]()
        coverage = export_symbol(OUT, symbol, bars, missing)
        manifest = {**manifest, symbol: coverage}
        manifest_path.write_text(json.dumps(manifest, indent=2) + '\n')
        print(f"  {len(bars):,} 根，{coverage['start']} 至 {coverage['end']}，缺 {len(missing)} 天")


if __name__ == '__main__':
    main()
