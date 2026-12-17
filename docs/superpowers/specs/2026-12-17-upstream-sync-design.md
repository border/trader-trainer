# 原仓库同步设计

状态：已确认（2026-12-17）

## 目的

本仓库 fork 自 https://github.com/swen-chan/trader-trainer 。需要一条命令把原仓库的更新同步到本地 `main`，同时在 `develop` 上做自己的开发。

## 分支

| 分支 | 用途 |
|---|---|
| `upstream` | 跟踪原仓库的 `main`，只快进，不在上面开发 |
| `main` | 合并 `upstream` 的更新 |
| `develop` | 日常开发 |

## 用法

在 `develop` 上运行：

```bash
scripts/sync-upstream.sh          # 同步到本地 main
scripts/sync-upstream.sh --push   # 同步后再把 main 推送到 origin
git merge main                    # 需要时，把更新合并到 develop
bash scripts/sync-upstream.test.sh  # 运行脚本测试
```

## 脚本行为

1. 已跟踪的文件有未提交改动时停止。
2. 拉取原仓库；缺少 `upstream` 远程时自动添加。
3. 本地 `upstream` 无法快进时停止，不强制覆盖。
4. 把 `upstream` 合并到 `main`；有冲突则撤销合并并报错。
5. 回到运行前所在的分支。

## 方案取舍

- **脚本放在 `develop`（采用）**：`main` 没有自己的提交，同步基本都能快进。
- 脚本放在 `main`：任何分支都能直接用，但原仓库每次更新都会多一个合并提交。

## 不包含

- 定时执行。
- 自动合并到 `develop`。
