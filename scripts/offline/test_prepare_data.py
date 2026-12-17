"""prepare_data.py 的测试，不联网。用法：~/venv/bin/python -m pytest scripts/offline"""
import gzip
import io
import json
import lzma
import struct
import sys
import zipfile
from pathlib import Path

import pandas as pd
import pytest

sys.path.insert(0, str(Path(__file__).parent))
import prepare_data as pd_  # noqa: E402


def bars(times, price=100.0, volume=1.0):
    idx = pd.DatetimeIndex(pd.to_datetime(times, utc=True), name='ts')
    return pd.DataFrame(
        {'open': price, 'high': price, 'low': price, 'close': price, 'volume': volume}, index=idx)


def test_histdata_shifts_one_hour_only_when_us_and_eu_dst_disagree():
    d = bars(['2024-01-17 14:30', '2024-03-18 12:30', '2024-07-17 13:30', '2025-10-29 12:30'])
    out = pd_.fix_histdata_clock(d)
    assert [t.strftime('%m-%d %H:%M') for t in out.index] == [
        '01-17 14:30', '03-18 13:30', '07-17 13:30', '10-29 13:30']


def test_histdata_clock_is_left_alone_before_2019():
    d = bars(['2016-03-16 13:30', '2018-03-14 13:30', '2018-10-31 13:30', '2019-03-13 12:30'])
    out = pd_.fix_histdata_clock(d)
    assert [t.strftime('%Y-%m-%d %H:%M') for t in out.index] == [
        '2016-03-16 13:30', '2018-03-14 13:30', '2018-10-31 13:30', '2019-03-13 13:30']


def test_combine_prefers_first_source_inside_its_range():
    primary = bars(['2024-01-02 00:00', '2024-01-02 00:02'], price=1)
    backup = bars(['2024-01-01 23:59', '2024-01-02 00:01', '2024-01-02 00:03'], price=2)
    out = pd_.combine(primary, backup)
    assert out.close.tolist() == [2, 1, 1, 2]  # 00:01 在主数据范围内，不用备用数据填


def test_gap_days_marks_both_days_when_gap_crosses_midnight_and_ignores_rollover():
    minutes = pd.date_range('2023-03-07 00:00', '2023-03-09 23:59', freq='min', tz='UTC')
    keep = ~(((minutes >= '2023-03-07 22:00') & (minutes < '2023-03-07 23:00'))
             | ((minutes >= '2023-03-08 21:00') & (minutes < '2023-03-09 00:30')))
    assert pd_.gap_days(bars(minutes[keep])) == ['2023-03-08', '2023-03-09']


def test_gap_days_detects_a_single_missing_hour():
    minutes = pd.date_range('2023-03-08 00:00', '2023-03-08 20:00', freq='min', tz='UTC')
    keep = (minutes < '2023-03-08 14:00') | (minutes >= '2023-03-08 15:00')
    assert pd_.gap_days(bars(minutes[keep])) == ['2023-03-08']


@pytest.mark.parametrize('close,reopen', [
    ('2023-03-08 21:57', '2023-03-08 23:00'),  # 冬令时，纽约 17:00 维护
    ('2023-06-07 20:57', '2023-06-07 22:00'),  # 夏令时
])
def test_gap_days_ignores_new_york_rollover(close, reopen):
    assert pd_.gap_days(bars([close, reopen])) == []


def test_gap_days_ignores_weekend():
    assert pd_.gap_days(bars(['2023-03-10 21:59', '2023-03-12 22:00'])) == []


def test_replace_days_swaps_whole_day():
    base = bars(['2023-03-08 01:00', '2023-03-09 01:00'], price=1)
    out = pd_.replace_days(base, {'2023-03-09': bars(['2023-03-09 05:00'], price=9)})
    assert out.close.tolist() == [1, 9]
    assert str(out.index[-1]) == '2023-03-09 05:00:00+00:00'


def test_parse_bi5_scales_price_and_drops_zero_volume():
    raw = struct.pack('>IIIIIf', 60, 2000000, 2001000, 1999000, 2002000, 1.5)
    raw += struct.pack('>IIIIIf', 120, 2000000, 2000000, 2000000, 2000000, 0.0)
    out = pd_.parse_bi5(lzma.compress(raw, format=lzma.FORMAT_ALONE), '2023-03-09', 1000)
    assert len(out) == 1
    assert out.iloc[0][['open', 'high', 'low', 'close']].tolist() == [2000, 2002, 1999, 2001]
    assert str(out.index[0]) == '2023-03-09 00:01:00+00:00'


@pytest.mark.parametrize('stamp', ['1735689600000', '1735689600000000'])
def test_parse_binance_zip_accepts_ms_and_us_timestamps(stamp):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, 'w') as z:
        z.writestr('x.csv', f'{stamp},1,3,0.5,2,7,0,0,0,0,0,0\n')
    out = pd_.parse_binance_zip(buf.getvalue())
    assert str(out.index[0]) == '2025-01-01 00:00:00+00:00'
    assert out.iloc[0].tolist() == [1, 3, 0.5, 2, 7]


def test_rollup_keeps_ohlcv_semantics():
    d = bars(['2024-01-02 00:00', '2024-01-02 00:59', '2024-01-02 01:00'])
    d['open'], d['close'] = [1, 2, 3], [5, 6, 7]
    d['high'], d['low'] = [9, 8, 7], [1, 0, 3]
    out = pd_.rollup(d, 'h')
    assert out.iloc[0].tolist() == [1, 9, 0, 6, 2]
    assert len(out) == 2


def test_export_writes_day_hour_year_files_and_coverage(tmp_path):
    d = bars(['2024-01-02 00:00', '2024-01-02 00:01', '2024-02-01 00:00'])
    cov = pd_.export_symbol(tmp_path, 'XAUUSD', d, missing_days=['2024-01-05'])
    assert cov == {'start': '2024-01-02', 'end': '2024-02-01', 'missingDays': ['2024-01-05']}
    day = json.loads(gzip.decompress((tmp_path / 'XAUUSD/min/2024-01-02.json.gz').read_bytes()))
    assert day == [[1704153600, 100, 100, 100, 100, 1], [1704153660, 100, 100, 100, 100, 1]]
    assert (tmp_path / 'XAUUSD/hour/2024-02.json.gz').exists()
    assert (tmp_path / 'XAUUSD/day/2024.json.gz').exists()


def test_export_removes_stale_files(tmp_path):
    stale = tmp_path / 'XAUUSD/min/1999-01-01.json.gz'
    stale.parent.mkdir(parents=True)
    stale.write_bytes(b'old')
    pd_.export_symbol(tmp_path, 'XAUUSD', bars(['2024-01-02 00:00']), missing_days=[])
    assert not stale.exists()


def test_fetch_retries_then_caches(tmp_path):
    calls = []

    def opener(url):
        calls.append(url)
        if len(calls) < 3:
            raise OSError('503')
        return b'data'

    target = tmp_path / 'a.bin'
    assert pd_.fetch('http://x', target, opener=opener, sleep=lambda _: None) == b'data'
    assert pd_.fetch('http://x', target, opener=opener, sleep=lambda _: None) == b'data'
    assert len(calls) == 3


def test_fetch_returns_none_after_all_retries(tmp_path):
    def opener(url):
        raise OSError('503')

    assert pd_.fetch('http://x', tmp_path / 'a', opener=opener, sleep=lambda _: None) is None
    assert not (tmp_path / 'a').exists()


def test_internal_missing_days_lists_days_without_bars():
    d = bars(['2024-01-01 00:00', '2024-01-04 00:00'])
    assert pd_.days_without_bars(d) == ['2024-01-02', '2024-01-03']
