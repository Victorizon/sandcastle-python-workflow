"""Fail-closed verified-state SHA-256 cache for `scripts/verify_workflow_ready.py`."""

from __future__ import annotations

import hashlib
import importlib.metadata
import json
import os
import site
import subprocess
import sys
import tempfile
from collections.abc import Callable
from pathlib import Path
from typing import cast

CACHE_REL_PATH = Path(".sandcastle") / ".cache" / "verify-check-cache.json"
_PYTEST_HOOK_FILENAMES: frozenset[str] = frozenset(
    {"conftest.py", "pytest.ini", "tox.ini", "setup.cfg", "sitecustomize.py", "usercustomize.py"}
)
_ROOT_TOOL_CONFIGS: frozenset[str] = frozenset(
    {
        "ruff.toml",
        ".ruff.toml",
        "pyrightconfig.json",
        ".coveragerc",
        "pytest.toml",
        ".pytest.toml",
        ".importlinter",
    }
)
_SCAN_DIRS: tuple[str, ...] = ("src", "tests", "tests_tooling", "scripts")
_SKIP_WALK_DIRS: frozenset[str] = frozenset(
    {
        "__pycache__",
        ".pytest_cache",
        ".mypy_cache",
        ".ruff_cache",
        ".venv",
        "node_modules",
        ".git",
    }
)
_ENV_FINGERPRINT_KEYS: tuple[str, ...] = (
    "HYPOTHESIS_PROFILE",
    "MUTATION_WORKERS",
    "PYTHONPATH",
    "PYTEST_ADDOPTS",
    "PYTEST_DISABLE_PLUGIN_AUTOLOAD",
    "PYTEST_PLUGINS",
    "COVERAGE_FILE",
    "COVERAGE_RCFILE",
    "COVERAGE_PROCESS_START",
    "PYTHONUTF8",
    "PYTHONNOUSERSITE",
    "PYTHONIOENCODING",
    "PYTHONWARNINGS",
    "PYTHONDONTWRITEBYTECODE",
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_NOSYSTEM",
    "PATH",
    "CI",
    "VIRTUAL_ENV",
)


def _hash_path_entry(
    root: Path, path: Path, prefix: bytes, update: Callable[[bytes], None]
) -> None:
    rel_b = path.relative_to(root).as_posix().encode("utf-8", errors="surrogateescape")
    if path.is_symlink():
        target_b = os.readlink(path).encode("utf-8", errors="surrogateescape")
        if path.is_file():
            update(prefix + b"SYM:" + rel_b + b":" + target_b + b":" + path.read_bytes() + b"\0")
        elif path.is_dir():
            update(prefix + b"SYM_DIR:" + rel_b + b":" + target_b + b"\0")
        else:
            update(prefix + b"SYM_BROKEN:" + rel_b + b":" + target_b + b"\0")
    elif path.is_file():
        update(prefix + b"FILE:" + rel_b + b":" + path.read_bytes() + b"\0")
    elif path.is_dir():
        update(prefix + b"DIR:" + rel_b + b"\0")
    else:
        update(prefix + b"MISS:" + rel_b + b"\0")


def _hash_git_state(root: Path, update: Callable[[bytes], None]) -> bool:
    for ref in ("HEAD", "main", "origin/main"):
        try:
            proc = subprocess.run(
                ["git", "-c", "safe.directory=*", "rev-parse", "--verify", "--quiet", ref],
                cwd=root,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                check=False,
            )
        except OSError:
            return False
        if proc.returncode != 0:
            if ref == "HEAD":
                return False
            update(f"REF:{ref}:MISSING\0".encode())
        else:
            update(f"REF:{ref}:{proc.stdout.strip()}\0".encode())

    try:
        ls_proc = subprocess.run(
            [
                "git",
                "-c",
                "safe.directory=*",
                "ls-files",
                "-z",
                "--cached",
                "--others",
                "--exclude-standard",
            ],
            cwd=root,
            capture_output=True,
            check=False,
        )
    except OSError:
        return False
    if ls_proc.returncode != 0:
        return False

    rels = sorted(
        entry.decode("utf-8", errors="surrogateescape")
        for entry in ls_proc.stdout.split(b"\x00")
        if entry
    )
    for rel in rels:
        if rel != ".coverage.json":
            _hash_path_entry(root, root / rel, b"", update)
    return True


def _raise_walk_error(err: OSError) -> None:
    raise err


def _dir_identity(dir_path: Path) -> tuple[str, tuple[int, int] | None]:
    st = dir_path.stat()
    ino_key = (st.st_dev, st.st_ino) if st.st_ino else None
    return os.path.realpath(dir_path), ino_key


def _mark_dir_visited(dir_path: Path, seen_real: set[str], seen_inos: set[tuple[int, int]]) -> bool:
    real, ino_key = _dir_identity(dir_path)
    if real in seen_real or (ino_key is not None and ino_key in seen_inos):
        return False
    seen_real.add(real)
    if ino_key is not None:
        seen_inos.add(ino_key)
    return True


def _can_descend_dir(dir_path: Path, seen_real: set[str], seen_inos: set[tuple[int, int]]) -> bool:
    try:
        real, ino_key = _dir_identity(dir_path)
    except OSError:
        if dir_path.is_symlink():
            return False
        raise
    return real not in seen_real and (ino_key is None or ino_key not in seen_inos)


def _walk_matching_paths(
    root: Path,
    base: Path,
    predicate: Callable[[str], bool],
    scan_map: dict[str, Path],
) -> None:
    if base.is_symlink():
        scan_map[base.relative_to(root).as_posix()] = base
    if not base.is_dir():
        return
    seen_real: set[str] = set()
    seen_inos: set[tuple[int, int]] = set()
    for dirpath, dirnames, filenames in os.walk(base, followlinks=True, onerror=_raise_walk_error):
        cur = Path(dirpath)
        if not _mark_dir_visited(cur, seen_real, seen_inos):
            dirnames[:] = []
            continue
        kept_dirs: list[str] = []
        for d in sorted(dirnames):
            if d in _SKIP_WALK_DIRS:
                continue
            d_path = cur / d
            if d_path.is_symlink():
                scan_map[d_path.relative_to(root).as_posix()] = d_path
            if _can_descend_dir(d_path, seen_real, seen_inos):
                kept_dirs.append(d)
        dirnames[:] = kept_dirs
        for fname in sorted(filenames):
            if predicate(fname):
                fpath = cur / fname
                scan_map[fpath.relative_to(root).as_posix()] = fpath


def _hash_hook_and_python_files(root: Path, update: Callable[[bytes], None]) -> None:
    extra_names = _PYTEST_HOOK_FILENAMES | _ROOT_TOOL_CONFIGS
    scan_map: dict[str, Path] = {}
    for name in sorted(extra_names):
        candidate = root / name
        if candidate.is_symlink() or candidate.is_file():
            scan_map[name] = candidate

    def is_code_or_hook(fname: str) -> bool:
        return fname.endswith((".py", ".pyi")) or fname in extra_names

    for sub in _SCAN_DIRS:
        _walk_matching_paths(root, root / sub, is_code_or_hook, scan_map)

    _walk_matching_paths(
        root,
        root / "tests" / "fixtures",
        lambda fname: fname.endswith(".json"),
        scan_map,
    )

    for rel in sorted(scan_map):
        _hash_path_entry(root, scan_map[rel], b"HOOK:", update)


def _hash_runtime_and_env(update: Callable[[bytes], None]) -> None:
    update(f"PY:{sys.executable}:{sys.version}\0".encode())
    dists = sorted((dist.name, dist.version) for dist in importlib.metadata.distributions())
    for name, version in dists:
        update(f"PKG:{name}=={version}\0".encode())

    pyvenv_cfg = Path(sys.prefix) / "pyvenv.cfg"
    if pyvenv_cfg.is_file():
        update(b"VENV:" + pyvenv_cfg.read_bytes() + b"\0")

    site_dirs: list[str] = [*site.getsitepackages()]
    user_site = site.getusersitepackages()
    if user_site:
        site_dirs.append(user_site)
    for site_dir in sorted(set(site_dirs)):
        dir_path = Path(site_dir)
        if not dir_path.is_dir():
            continue
        for pth_file in sorted(dir_path.glob("*.pth")):
            if pth_file.is_file():
                update(
                    b"PTH:" + str(pth_file).encode("utf-8") + b":" + pth_file.read_bytes() + b"\0"
                )

    for key in _ENV_FINGERPRINT_KEYS:
        val = os.environ.get(key)
        encoded = "<UNSET>" if val is None else val
        update(f"ENV:{key}={encoded}\0".encode())


def compute_verify_fingerprint(root: Path) -> str | None:
    """Return SHA-256 over git refs, repo files, pytest hooks, venv packages, and env vars."""
    hasher = hashlib.sha256()
    try:
        if not _hash_git_state(root, hasher.update):
            return None
        _hash_hook_and_python_files(root, hasher.update)
        _hash_runtime_and_env(hasher.update)
    except OSError:
        return None
    return hasher.hexdigest()


def read_cached_pass(cache_path: Path, fingerprint: str) -> bool:
    """Return True iff `cache_path` contains a valid pass entry for `fingerprint`."""
    try:
        raw: object = json.loads(cache_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return False
    if not isinstance(raw, dict):
        return False
    data = cast("dict[str, object]", raw)
    return data.get("passed") is True and data.get("fingerprint") == fingerprint


def write_cached_pass(cache_path: Path, fingerprint: str) -> None:
    """Atomically persist a verified pass entry for `fingerprint`."""
    cache_path.parent.mkdir(parents=True, exist_ok=True)
    payload = json.dumps({"passed": True, "fingerprint": fingerprint}, indent=2) + "\n"
    fd, tmp_name = tempfile.mkstemp(prefix="verify-cache-", suffix=".tmp", dir=cache_path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(payload)
        os.replace(tmp_name, cache_path)
    except BaseException:
        Path(tmp_name).unlink(missing_ok=True)
        raise
