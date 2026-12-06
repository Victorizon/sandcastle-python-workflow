#!/usr/bin/env sh
set -eu
common_root=""
if common_dir="$(git rev-parse --git-common-dir 2>/dev/null)" && [ -n "$common_dir" ]; then
  common_root="$(cd "$common_dir/.." 2>/dev/null && pwd || true)"
fi
for candidate in \
  .venv/bin/python \
  .venv/Scripts/python.exe \
  ${common_root:+"$common_root/.venv/bin/python"} \
  ${common_root:+"$common_root/.venv/Scripts/python.exe"}
do
  if [ -x "$candidate" ] && "$candidate" -c "" >/dev/null 2>&1; then
    exec "$candidate" scripts/hook_run.py "$@"
  fi
done
for cmd in python python3; do
  if py="$(command -v "$cmd" 2>/dev/null)" && "$py" -c "" >/dev/null 2>&1; then
    exec "$py" scripts/hook_run.py "$@"
  fi
done
echo "hook_run.sh: no working python interpreter found in .venv or PATH" >&2
exit 127
