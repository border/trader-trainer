#!/usr/bin/env bash
# 把原仓库的 main 同步到本地 upstream 分支，再合并到本地 main。
# 用法：scripts/sync-upstream.sh [--push]
set -euo pipefail

UPSTREAM_URL="${UPSTREAM_URL:-https://github.com/swen-chan/trader-trainer.git}"
REMOTE=upstream
MIRROR=upstream
MAIN=main
START_REF=""

die() { echo "错误：$*" >&2; exit 1; }

usage() {
  echo "用法：scripts/sync-upstream.sh [--push]"
  echo "  --push  合并成功后把 ${MAIN} 推送到 origin（默认不推送）"
}

# 无论成功还是失败，都回到运行前所在的分支或提交
restore_start_ref() {
  local code=$?
  if [ -n "$START_REF" ] && [ "$(current_ref)" != "$START_REF" ]; then
    if git show-ref --verify --quiet "refs/heads/$START_REF"; then
      git switch --quiet "$START_REF" || code=1
    else
      git switch --quiet --detach "$START_REF" || code=1
    fi
  fi
  exit "$code"
}

current_ref() { git symbolic-ref --quiet --short HEAD || git rev-parse HEAD; }

fetch_upstream() {
  if ! git remote get-url "$REMOTE" >/dev/null 2>&1; then
    git remote add "$REMOTE" "$UPSTREAM_URL"
    # 不生成 refs/remotes/upstream/HEAD，避免与本地 upstream 分支重名产生歧义
    git config "remote.$REMOTE.followRemoteHEAD" never
  fi
  git fetch --quiet "$REMOTE"
}

check_mirror_can_fast_forward() {
  git show-ref --verify --quiet "refs/heads/$MIRROR" || return 0
  git merge-base --is-ancestor "refs/heads/$MIRROR" "refs/remotes/$REMOTE/$MAIN" ||
    die "本地 ${MIRROR} 无法快进：原仓库可能改写过历史，或 ${MIRROR} 上有本地提交。请人工确认后再处理。"
}

merge_into_main() {
  git merge --no-edit "refs/heads/$MIRROR" && return 0
  if git rev-parse --verify --quiet MERGE_HEAD >/dev/null; then
    git merge --abort
    die "合并到 ${MAIN} 时有冲突，已撤销。请手动执行：git switch ${MAIN} && git merge refs/heads/${MIRROR}"
  fi
  die "合并到 ${MAIN} 失败，${MAIN} 未改动，原因见上方 git 输出。"
}

main() {
  local push=false
  case "${1:-}" in
    "") ;;
    --push) push=true ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; exit 2 ;;
  esac

  cd "$(git rev-parse --show-toplevel)"
  [ -z "$(git status --porcelain --untracked-files=no)" ] ||
    die "工作区有未提交的改动，请先提交或 stash。"

  fetch_upstream
  check_mirror_can_fast_forward

  START_REF="$(current_ref)"
  trap restore_start_ref EXIT
  git switch --quiet "$MAIN"
  git branch --quiet --force --track "$MIRROR" "refs/remotes/$REMOTE/$MAIN"
  merge_into_main

  if "$push"; then git push origin "$MAIN"; fi
  echo "同步完成：${MAIN} 现在是 $(git log -1 --format='%h %s' "$MAIN")"
}

# 整个脚本读完后才执行，因此切换分支时脚本文件消失也不受影响
main "$@"
