# 脚本说明

以下命令都在仓库根目录、`develop` 分支上运行。脚本只提交在 `develop`，切到 `main` 后看不到。

## sync-upstream.sh

把[原仓库](https://github.com/swen-chan/trader-trainer)的 `main` 同步到本地 `upstream` 分支，再合并到本地 `main`，完成后回到原来的分支。

```bash
scripts/sync-upstream.sh          # 同步原仓库到本地 upstream，并合并到 main
scripts/sync-upstream.sh --push   # 同上，再把 main 推到 origin
git merge main                    # 需要时把更新合并到 develop
```

脚本在以下情况会报错停止：

| 提示 | 处理方法 |
|---|---|
| 工作区有未提交的改动 | 先提交或 `git stash`，再重新运行 |
| 合并到 main 时有冲突 | 合并已自动撤销。执行 `git switch main && git merge refs/heads/upstream`，手动解决冲突后提交 |
| 本地 upstream 无法快进 | 原仓库可能改写过历史，或 `upstream` 上有本地提交。先用 `git log --oneline --graph refs/heads/upstream upstream/main` 查看差异，再决定如何处理 |

## sync-upstream.test.sh

`sync-upstream.sh` 的测试，在临时仓库里运行，不联网，也不影响当前仓库。修改同步脚本后运行：

```bash
bash scripts/sync-upstream.test.sh
```

设计说明见[原仓库同步设计](../docs/superpowers/specs/2026-12-17-upstream-sync-design.md)。

## offline/prepare_data.py

准备断网训练用的 BTC、黄金和纳指 1 分钟数据，输出到 `market-data.local/`（已被 `.gitignore` 忽略）。第一次运行需要联网，可以中断后重跑，已下载的文件不会重复下载。

```bash
~/venv/bin/python scripts/offline/prepare_data.py                    # 准备全部标的
~/venv/bin/python scripts/offline/prepare_data.py --symbols XAUUSD   # 只准备一个标的
npm run dev:offline                                                  # 用本地数据启动
```

- 黄金和纳指读取 `smc-quant/cache`（只读）。目录不在默认位置时，用环境变量 `SMC_CACHE` 指定。
- 更新数据：`smc-quant` 有新数据或想补下载失败的日期时，重新运行准备脚本，再重启 `npm run dev:offline`。
- 启动页提示缺少某些日期时，换一个区间；离线模式不会改用合成行情。
- 黄金没有成交量，成交量副图基本是空的。

修改后运行测试：

```bash
~/venv/bin/python -m pytest scripts/offline   # 准备脚本
npm test                                      # 本地数据接口和范围检查
```

设计说明见[本地离线训练设计](../docs/superpowers/specs/2026-12-17-offline-training-design.md)。
