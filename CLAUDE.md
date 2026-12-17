# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

Trader Trainer 是历史行情回放与模拟交易训练终端：React 18 + Vite 单页应用，加两个 Vercel 函数。本仓库 fork 自 https://github.com/swen-chan/trader-trainer 。

## 分支规则

| 分支 | 规则 |
|---|---|
| `develop` | 默认开发分支。所有本地改动都提交到这里；另开的功能分支从 `develop` 拉出，完成后合并回 `develop` |
| `main` | 与原仓库的 `main` 保持内容相同。不在上面提交，也不把 `develop` 或功能分支合并进来 |
| `upstream` | 原仓库 `main` 的本地镜像，只快进，不在上面提交 |

- 提交前先确认当前分支。如果在 `main` 或 `upstream` 上，先切到 `develop`。
- 提 PR 时目标选 `origin`（border/trader-trainer）的 `develop`，不要选默认的 `main` 或原仓库。
- `main` 只通过 `scripts/sync-upstream.sh` 更新，之后用 `git merge main` 把更新带进 `develop`。用法和报错处理见 `scripts/README.md`。
- 本地分支与远程都叫 `upstream`，在 git 命令里用 `refs/heads/upstream` 指本地分支，用 `upstream/main` 指远程分支。

## 命令

```bash
npm ci                               # 安装依赖（CI 用 Node 22）
npm run dev                          # 纯前端开发，http://127.0.0.1:5173
npm run dev:offline                  # 断网训练，先用 scripts/offline/prepare_data.py 准备数据
vercel dev                           # 需要联调 /api/* 时使用
npm test                             # 全部单元测试（vitest run）
npx vitest run -t "weekly buckets"   # 按名称运行单个测试
npm run build                        # 类型检查（tsc -b）+ 生产构建
bash scripts/sync-upstream.test.sh   # 同步脚本的测试
```

- 没有配置 lint，类型检查靠 `npm run build`。
- CI 只在推送到 `main` 或 PR 目标为 `main` 时运行，`develop` 没有 CI，所以提交前要在本地跑 `npm test` 和 `npm run build`。
- `tsconfig.json` 只包含 `src`。`api/` 能被类型检查，是因为 `engine.test.ts` 导入了它；`api/` 下新增的文件若没有被 `src` 引用，就不会被检查。

## 架构

### 回放主流程

`src/App.tsx` 持有全部会话状态，没有使用状态管理库或路由库。一局训练的数据流：

1. `loadMarketDataset`（`src/data/binanceService.ts`，也负责黄金和纳指）返回 `MarketDataset`：1 分钟 K 线 `minuteBars`，加各周期的前置历史 `preWarm`。
2. `advanceMinutes`（`App.tsx`）按播放速度推进。它先 `structuredClone` 当前 `ReplaySession`，再把 1 分钟 K 线逐根交给 `processMinuteBar`，最后一次性 `setActiveSession`。
3. `processMinuteBar`（`src/engine/matchingEngine.ts`）处理撮合并推进 `currentClock`，返回触发事件；`App.tsx` 据此弹提示或自动暂停。
4. `buildTimeframeSeries`（`src/engine/aggregator.ts`）用已完成的 1 分钟 K 线合成各周期图表，交给 `ChartPane` 绘制。
5. 会话变化后延迟 350ms 写入 IndexedDB（`src/data/storage.ts`）。

`ReplaySession`（`src/types/trading.ts`）是核心数据结构，引擎、持久化、复盘统计和排行榜都依赖它。会话会原样存进 IndexedDB，新增字段时要兼容没有该字段的旧存档（参考 `marginMode?` 的写法）。

### 零未来函数（最重要的约束）

任何展示给用户的数据都不能晚于 `session.currentClock`：

- 时间为 `T` 的 1 分钟 K 线覆盖 `[T, T+60)`，只有 `T < currentClock` 才算已完成。
- 高周期的未收盘 K 线只能由已完成的 1 分钟 K 线合成，不能直接使用交易所的高周期数据。
- 指标、宏观行情、财经日历的公布值和快讯都遵守同一规则，相关函数通常接收 `currentClock` 参数。
- 内部时间统一为 UTC 秒；周线从周一 00:00 UTC 开始。

### 撮合引擎

- `placeMarketOrder`、`placeLimitOrder` 等用户操作会克隆会话并返回新对象。`applyFill`、`processMinuteBar`、`syncPositionAndOrders`、`recordEquitySnapshot` 会直接修改传入的会话，只能传已克隆的对象。
- 单根 K 线内的价格路径：阳线按 开→低→高→收，阴线按 开→高→低→收。同一段内先触及的价位先成交，这决定了止损和止盈谁先触发。
- 跳空越过止损、止盈、强平价或限价时，按开盘价成交，不按原定价位成交。
- 黄金和纳指非 7×24 小时交易：间隔达到 `WEEKEND_GAP_SECONDS`（12 小时）视为休市，弹窗暂停；更短的间隔静默跳过。休市检测在引擎里，暂停流程在 `App.tsx`。

### 行情与后端

- BTC 由浏览器直接请求 Binance；黄金和纳指经 `api/market-data.ts` 代理并解码 Dukascopy `.bi5` 数据。拉取到的历史数据缓存在 IndexedDB。
- 真实数据源失败时不会报错中断，而是改用合成行情（`source: 'SYNTHETIC_FALLBACK'`）。`npm run dev` 没有 `/api`，所以黄金和纳指总是合成行情，排行榜也只存在 localStorage。排查数据问题时先看 `source`。
- 离线模式（`vite --mode offline`）由 `scripts/offline/offlineDataPlugin.ts` 用 `market-data.local/` 的文件代替上述接口，并注入数据范围清单（`src/data/offlineMode.ts` 的 `OFFLINE_MANIFEST`，其他模式为 `null`）。此时缺数据会报错，不会改用合成行情，也不读写 IndexedDB 行情缓存。
- `api/leaderboard.ts` 的存储优先级：Neon Postgres、Upstash/Vercel KV Redis、内存。没有配置环境变量时使用内存，测试走的就是这条路径。
- 同源校验覆盖 `/api/market-data` 和排行榜的 `POST`，排行榜的 `GET` 不校验。`vercel.json` 会把 `/api/` 以外的路径都重写到 `index.html`。

## 项目约定

- **新增或修改标的**：精度、单位和交易时段都来自 `src/data/assets.ts` 的 `ASSET_SPECS`，格式化和取整用同文件的函数，不要写死。`api/` 不引用 `src`，有自己的标的列表，需要同步修改。
- **双语文案**：所有用户可见文案都要有中英文。组件里用 `useI18n()` 的 `tr(中文, 英文)`；引擎和数据层不依赖 React，通过 `document.documentElement.lang` 判断语言。
- **样式**：集中在 `src/styles.css`，新样式优先使用 `:root` 里的颜色和字体变量（组件和图表代码里已有一些写死的色值）；图标用 `lucide-react`。
- **存储键名**：IndexedDB 库名 `btc_replay_trainer_db` 和部分 localStorage 键沿用旧项目名，改名会丢失用户的存档和设置。
