#!/usr/bin/env bash
# sync-upstream.sh 的测试：每个用例都在独立的临时 git 仓库里运行，不联网。
# 用法：bash scripts/sync-upstream.test.sh
set -uo pipefail

SCRIPT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/sync-upstream.sh"
ROOT="$(mktemp -d)"
trap 'rm -rf "$ROOT"' EXIT

# 隔离使用者的全局 git 配置（签名、hooks 等）
export GIT_CONFIG_GLOBAL="$ROOT/gitconfig" GIT_CONFIG_NOSYSTEM=1
git config --global user.name test
git config --global user.email test@example.com
git config --global init.defaultBranch main

fail() { echo "    $*"; return 1; }
assert_eq() { [ "$1" = "$2" ] || fail "$3: 期望 [$2]，实际 [$1]"; }
assert_contains() { case "$1" in *"$2"*) ;; *) fail "输出缺少 [$2]，实际: $1" ;; esac; }
sha() { git -C "$1" rev-parse "$2"; }
commit() { # <仓库> <文件> <内容>
  printf '%s\n' "$3" > "$1/$2" && git -C "$1" add "$2" && git -C "$1" commit -qm "$2: $3"
}

# 建出 source（原仓库）、origin.git（fork）、work（本地，停在 develop）
setup() {
  DIR="$(mktemp -d "$ROOT/case.XXXXXX")"
  SRC="$DIR/source" ORIGIN="$DIR/origin.git" WORK="$DIR/work"
  git init -q "$SRC" && commit "$SRC" file.txt base
  git clone -q --bare "$SRC" "$ORIGIN"
  git clone -q "$ORIGIN" "$WORK"
  git -C "$WORK" switch -qc develop
}
run() { OUT="$(cd "$WORK" && UPSTREAM_URL="$SRC" bash "$SCRIPT" "$@" 2>&1)"; CODE=$?; }

test_fast_forwards_main_and_returns_to_branch() {
  commit "$SRC" file.txt v2; run
  assert_eq "$CODE" 0 "退出码 ($OUT)" &&
  assert_eq "$(sha "$WORK" refs/heads/upstream)" "$(sha "$SRC" main)" upstream &&
  assert_eq "$(sha "$WORK" main)" "$(sha "$SRC" main)" main &&
  assert_eq "$(git -C "$WORK" branch --show-current)" develop 当前分支
}

test_rerun_updates_existing_upstream_branch() {
  run; commit "$SRC" file.txt v2; run
  assert_eq "$CODE" 0 "退出码 ($OUT)" &&
  assert_eq "$(sha "$WORK" refs/heads/upstream)" "$(sha "$SRC" main)" upstream &&
  assert_eq "$(sha "$WORK" main)" "$(sha "$SRC" main)" main
}

test_works_when_started_on_upstream_branch() {
  run; git -C "$WORK" switch -q upstream; commit "$SRC" file.txt v2; run
  assert_eq "$CODE" 0 "退出码 ($OUT)" &&
  assert_eq "$(sha "$WORK" HEAD)" "$(sha "$SRC" main)" HEAD &&
  assert_eq "$(git -C "$WORK" branch --show-current)" upstream 当前分支
}

test_merges_when_main_has_own_commits() {
  git -C "$WORK" switch -q main; commit "$WORK" local.txt mine
  git -C "$WORK" switch -q develop; commit "$SRC" file.txt v2; run
  assert_eq "$CODE" 0 "退出码 ($OUT)" &&
  assert_eq "$(git -C "$WORK" show main:local.txt)" mine 本地提交 &&
  assert_eq "$(git -C "$WORK" show main:file.txt)" v2 上游提交
}

test_conflict_is_rolled_back() {
  git -C "$WORK" switch -q main; commit "$WORK" file.txt mine
  git -C "$WORK" switch -q develop; commit "$SRC" file.txt theirs
  local before; before="$(sha "$WORK" main)"; run
  assert_eq "$CODE" 1 "退出码 ($OUT)" &&
  assert_contains "$OUT" 冲突 &&
  assert_eq "$(sha "$WORK" main)" "$before" main &&
  assert_eq "$(git -C "$WORK" status --porcelain)" "" 工作区 &&
  assert_eq "$(git -C "$WORK" branch --show-current)" develop 当前分支
}

test_dirty_worktree_is_refused() {
  commit "$SRC" file.txt v2; echo wip > "$WORK/file.txt"
  local before; before="$(sha "$WORK" main)"; run
  assert_eq "$CODE" 1 "退出码 ($OUT)" &&
  assert_contains "$OUT" 未提交 &&
  assert_eq "$(cat "$WORK/file.txt")" wip 未提交内容 &&
  assert_eq "$(sha "$WORK" main)" "$before" main
}

test_rewritten_upstream_history_is_refused() {
  commit "$SRC" file.txt v2; run
  local before; before="$(sha "$WORK" refs/heads/upstream)"
  git -C "$SRC" commit -q --amend -m rewritten; run
  assert_eq "$CODE" 1 "退出码 ($OUT)" &&
  assert_contains "$OUT" 改写 &&
  assert_eq "$(sha "$WORK" refs/heads/upstream)" "$before" upstream &&
  assert_eq "$(sha "$WORK" main)" "$before" main
}

test_does_not_push_by_default() {
  local before; before="$(sha "$ORIGIN" main)"; commit "$SRC" file.txt v2; run
  assert_eq "$CODE" 0 "退出码 ($OUT)" &&
  assert_eq "$(sha "$ORIGIN" main)" "$before" "origin main"
}

test_push_option_pushes_main() {
  commit "$SRC" file.txt v2; run --push
  assert_eq "$CODE" 0 "退出码 ($OUT)" &&
  assert_eq "$(sha "$ORIGIN" main)" "$(sha "$SRC" main)" "origin main"
}

test_unknown_option_is_refused() {
  run --bogus
  assert_eq "$CODE" 2 "退出码 ($OUT)" && assert_contains "$OUT" 用法
}

passed=0 failed=0
for t in $(declare -F | awk '$3 ~ /^test_/ {print $3}'); do
  setup
  if "$t"; then echo "ok   $t"; passed=$((passed + 1))
  else echo "FAIL $t"; failed=$((failed + 1)); fi
done
echo "通过 ${passed}，失败 ${failed}"
[ "$failed" -eq 0 ]
