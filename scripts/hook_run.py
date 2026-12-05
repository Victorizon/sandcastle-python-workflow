"""Run a hook tool from `.venv` when present, falling back to `sys.executable` / `PATH`.

Used by `.pre-commit-config.yaml` (`language: system`) so hooks work both on hosts
with `.venv` and inside Docker worktree containers (`/opt/venv` on `PATH`).
"""

from __future__ import annotations

import shutil
import subprocess
import sys
from pathlib import Path

from venv_run import ROOT, resolve_venv_tool


def resolve_hook_tool(name: str, root: Path = ROOT) -> Path | None:
    venv_tool = resolve_venv_tool(name, root=root)
    if venv_tool is not None:
        return venv_tool
    if name in ("python", "python3"):
        return Path(sys.executable)
    exe_dir = Path(sys.executable).parent
    candidates = (
        (exe_dir / f"{name}.exe", exe_dir / name) if sys.platform == "win32" else (exe_dir / name,)
    )
    for candidate in candidates:
        if candidate.is_file():
            return candidate
    found = shutil.which(name)
    return Path(found) if found is not None else None


def main(argv: list[str]) -> int:
    if not argv:
        print("usage: python scripts/hook_run.py <tool> [args...]", file=sys.stderr)
        return 2
    tool = resolve_hook_tool(argv[0])
    if tool is None:
        print(
            f"`{argv[0]}` not found in .venv, {Path(sys.executable).parent}, or PATH.",
            file=sys.stderr,
        )
        return 127
    return subprocess.run([str(tool), *argv[1:]], cwd=ROOT, check=False).returncode


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
