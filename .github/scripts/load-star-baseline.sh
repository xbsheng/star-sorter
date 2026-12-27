#!/usr/bin/env bash
set -euo pipefail

destination=$1
if git ls-remote --exit-code origin refs/heads/output >/dev/null; then
  git fetch origin refs/heads/output:refs/heads/output
elif [ "$?" -eq 2 ]; then
  echo "output 分支尚未创建，首次运行"
  exit 0
else
  echo "无法确认 output 分支是否存在" >&2
  exit 1
fi

# 优先使用当前路径，仅在该路径不存在时兼容旧路径。
current_path="$(git ls-tree --name-only refs/heads/output -- stars.json)"
if [ -n "$current_path" ]; then
  git show output:stars.json > "$destination"
else
  git show output:data/stars.json > "$destination"
fi
