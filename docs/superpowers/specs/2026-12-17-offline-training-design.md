# 本地离线训练设计

状态：方案 A 已确认（2026-12-17）

## 目的

断网时也能用真实历史行情训练 BTC、黄金和纳指。`npm run dev` 和线上版本的行为不变。

## 方案取舍

- **A. 导出成按日小文件，由 Vite 开发服务返回（采用）**：不增加 npm 依赖，对原仓库代码改动最小。代价是多占一份磁盘。
- B. 开发服务直接读 parquet：需要新增依赖，且每次解析整年文件。
- C. 预先灌进浏览器 IndexedDB：清缓存或换浏览器就丢失。

## 数据来源

| 标的 | 来源 |
|---|---|
| 纳指 | `smc-quant/cache/dukascopy/NQ`（2019-06-02 至 2026-10-16，有成交量）；之前和之后的日期用 HistData NSXUSD |
| 黄金 | HistData XAUUSD（无成交量）；2023-02 至 2023-07 有缺口的日期和 2025-10-21 从 Dukascopy 下载整日替换，包括只缺单个小时的日期 |
| BTC | Binance 公开历史包（data.binance.vision），2017-08 起 |

`smc-quant` 只读，不修改。

### HistData 时间校正

2019 年起，美国与欧洲夏令时不同步的几周（每年 3 月，以及 10 月底到 11 月初），`smc-quant` 里的 HistData parquet 时间戳偏早 1 小时。判定条件是该时刻伦敦与纽约的 UTC 偏移差为 4 小时，导出时加 60 分钟。2018 年及以前时间正确，不调整：这几周纳指的周日开盘是纽约 18:00，2019 年起变成 17:00。

依据：校正后纳指这些时段 151,112 根重叠 K 线的收盘价与 Dukascopy 全部一致（校正前几乎都不一致），黄金 2025-10-29 全天一致；Dukascopy 在这些周的最大波动分钟是纽约 09:30，HistData 是 08:30。

## 组成

| 文件 | 职责 |
|---|---|
| `scripts/offline/prepare_data.py` | 读取和下载数据，校正、补缺，导出到 `market-data.local/` |
| `scripts/offline/offlineDataPlugin.ts` | 按 `/api/market-data` 和 Binance K 线接口的格式返回本地数据 |
| `src/data/offlineMode.ts` | 数据范围检查、随机区间截止日 |

改动的原仓库文件：`package.json`、`vite.config.ts`、`src/data/binanceService.ts`、`src/data/storage.ts`、`src/components/SessionLauncher.tsx`、`src/App.tsx`。

## 行为

- `npm run dev:offline` 启动。缺少 `manifest.json` 时直接报错，提示先运行准备脚本。
- `manifest.json` 记录每个标的的起止日期和缺失日期。所选区间缺数据时，启动页显示缺哪几天，不改用合成行情。
- 离线模式不读写浏览器的行情缓存，避免无成交量的黄金数据混入在线模式。
- 随机区间的截止日不晚于本地数据的最后一天。
- 下载可以中断后重跑；下载失败的日期记入 `missingDays`。

## 不包含

- 线上版本使用 HistData。
- 外汇、白银、标普等新品种。
