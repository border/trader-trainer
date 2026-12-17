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
