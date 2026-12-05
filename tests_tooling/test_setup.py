"""Unit tests for the cross-platform installer (`scripts/setup.py`) and readiness verifier."""

from __future__ import annotations

import importlib.util
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path
from types import ModuleType

import pytest

ROOT = Path(__file__).resolve().parent.parent


def _load_script_module(name: str, filename: str) -> ModuleType:
    scripts_dir = str(ROOT / "scripts")
    if scripts_dir not in sys.path:
        sys.path.insert(0, scripts_dir)
    spec = importlib.util.spec_from_file_location(name, ROOT / "scripts" / filename)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


setup_mod = _load_script_module("setup_script", "setup.py")
verify_cache_mod = _load_script_module("verify_cache_script", "verify_cache.py")
verify_mod = _load_script_module("verify_workflow_ready_script", "verify_workflow_ready.py")


def test_parse_semver_major() -> None:
    assert setup_mod.parse_semver_major("v22.14.0\n") == 22
    assert setup_mod.parse_semver_major("20.11.1") == 20
    assert setup_mod.parse_semver_major("not-a-version") is None


def test_wsl_mounted_windows_path_detection() -> None:
    assert setup_mod.is_wsl_mounted_windows_path(Path("/mnt/c/Users/dev/repo"), "linux") is True
    assert setup_mod.is_wsl_mounted_windows_path(Path("/home/dev/repo"), "linux") is False
    assert setup_mod.is_wsl_mounted_windows_path(Path("/mnt/c/Users/dev/repo"), "win32") is False


def test_detect_agent_auth_recognizes_codex_and_claude(tmp_path: Path) -> None:
    home = tmp_path / "home"
    repo = tmp_path / "repo"
    home.mkdir()
    repo.mkdir()

    ok, detail = setup_mod.detect_agent_auth(env={}, home_dir=home, repo_root=repo)
    assert ok is False
    assert "no Codex" in detail

    # Codex auth file
    (home / ".codex").mkdir()
    (home / ".codex" / "auth.json").write_text("{}", encoding="utf-8")
    ok_codex, detail_codex = setup_mod.detect_agent_auth(env={}, home_dir=home, repo_root=repo)
    assert ok_codex is True
    assert "Codex" in detail_codex

    # Claude env token (without Codex)
    (home / ".codex" / "auth.json").unlink()
    ok_claude, detail_claude = setup_mod.detect_agent_auth(
        env={"CLAUDE_CODE_OAUTH_TOKEN": "tok"}, home_dir=home, repo_root=repo
    )
    assert ok_claude is True
    assert "Claude Code" in detail_claude


def test_setup_check_only_runs_cleanly_without_mutating_repo() -> None:
    res = subprocess.run(
        [
            sys.executable,
            str(ROOT / "scripts" / "setup.py"),
            "--check-only",
            "--skip-docker",
            "--skip-node",
        ],
        cwd=ROOT,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
    )
    assert res.returncode == 0, res.stdout + res.stderr
    assert "Preflight PASS." in res.stdout


def test_verify_workflow_ready_offline_json() -> None:
    res = subprocess.run(
        [sys.executable, str(ROOT / "scripts" / "verify_workflow_ready.py"), "--offline", "--json"],
        cwd=ROOT,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
    )
    assert res.returncode == 0, res.stdout + res.stderr
    data = json.loads(res.stdout)
    assert data["ready"] is True
    assert len(data["layers"]) == 5
    assert all(layer["passed"] is True for layer in data["layers"])


def test_setup_detects_broken_partial_venv_as_missing_python(tmp_path: Path) -> None:
    (tmp_path / ".venv").mkdir()
    assert setup_mod._venv_python(tmp_path).is_file() is False


def test_non_src_notebook_repo_adoption_runs_baselines_and_check_cleanly(tmp_path: Path) -> None:
    """Regression test for Issue #31: notebook-only / no-src repo with existing tests/."""
    repo = tmp_path / "notebook_repo"
    (repo / "scripts").mkdir(parents=True)
    (repo / "tests").mkdir(parents=True)
    (repo / "analysis.ipynb").write_text('{"cells": [], "nbformat": 4}\n', encoding="utf-8")
    (repo / "tests" / "test_notebook_helpers.py").write_text(
        "def test_basic_math() -> None:\n    assert 2 + 2 == 4\n",
        encoding="utf-8",
    )
    for name in ("check.py", "ratchet.py", "test_guard.py", "test_quality_ast.py"):
        shutil.copy2(ROOT / "scripts" / name, repo / "scripts" / name)
    shutil.copy2(ROOT / "pyproject.toml", repo / "pyproject.toml")

    # Initialize git so test_guard.py --base main works
    for git_args in (
        ["init", "-b", "main"],
        ["config", "user.email", "test@example.com"],
        ["config", "user.name", "Test"],
    ):
        subprocess.run(["git", *git_args], cwd=repo, check=True, capture_output=True)

    # Capture baselines without src/
    init_ratchet = subprocess.run(
        [sys.executable, "scripts/ratchet.py", "--init"],
        cwd=repo,
        capture_output=True,
        text=True,
        check=False,
    )
    assert init_ratchet.returncode == 0, init_ratchet.stdout + init_ratchet.stderr
    setup_mod._capture_coverage_baseline(Path(sys.executable), repo)
    cov_data = json.loads((repo / "scripts" / "coverage-baseline.json").read_text(encoding="utf-8"))
    assert cov_data == {"min_percent": 0.0}

    subprocess.run(["git", "add", "-A"], cwd=repo, check=True, capture_output=True)
    subprocess.run(["git", "commit", "-m", "adopt"], cwd=repo, check=True, capture_output=True)

    # check.py must pass cleanly without src/ or tests_tooling/
    check_res = subprocess.run(
        [sys.executable, "scripts/check.py"],
        cwd=repo,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
    )
    assert check_res.returncode == 0, check_res.stdout + check_res.stderr
    assert "ALL CHECKS PASSED." in check_res.stdout


def _init_stub_verify_repo(
    tmp_path: Path, exit_code: int = 0, git_init: bool = True
) -> tuple[Path, Path]:
    repo = tmp_path / "repo"
    required = [
        "pyproject.toml",
        "requirements-dev.txt",
        ".pre-commit-config.yaml",
        "scripts/ratchet.py",
        "scripts/ratchet-baseline.json",
        "scripts/branch_guard.py",
        "scripts/test_guard.py",
        "scripts/test_quality_ast.py",
        "scripts/coverage-baseline.json",
        "scripts/mutation_check.py",
        "scripts/anti_bloat_guard.py",
        "scripts/adversarial_scan.py",
        "scripts/venv_run.py",
        "scripts/setup.py",
        "scripts/upstream_report.py",
        "scripts/arch_map.py",
        "scripts/adr_miner.py",
        "LEGACY_REFACTORING_PLAYBOOK.md",
    ]
    for rel in required:
        p = repo / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text("# stub\n", encoding="utf-8")

    (repo / "src").mkdir(parents=True, exist_ok=True)
    (repo / "src" / "mod.py").write_text("VALUE = 1\n", encoding="utf-8")
    runs_log = repo / ".sandcastle" / "check_runs.log"
    runs_log.parent.mkdir(parents=True, exist_ok=True)
    (repo / ".gitignore").write_text(".sandcastle/\n.coverage*\n", encoding="utf-8")
    (repo / "scripts" / "check.py").write_text(
        "import sys\n"
        "from pathlib import Path\n"
        "log = Path('.sandcastle/check_runs.log')\n"
        "with log.open('a', encoding='utf-8') as fh:\n"
        "    fh.write('run\\n')\n"
        f"sys.exit({exit_code})\n",
        encoding="utf-8",
    )
    if git_init:
        for git_args in (
            ["init", "-b", "main"],
            ["config", "user.email", "test@example.com"],
            ["config", "user.name", "Test"],
            ["add", "-A"],
            ["commit", "-m", "init"],
        ):
            subprocess.run(["git", *git_args], cwd=repo, check=True, capture_output=True)
    return repo, runs_log


def test_verify_layer_3_cache_hits_invalidates_and_recovers(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo, runs_log = _init_stub_verify_repo(tmp_path)
    cache_path = repo / ".sandcastle" / ".cache" / "verify-check-cache.json"
    monkeypatch.delenv("COVERAGE_PROCESS_START", raising=False)
    monkeypatch.delenv("HYPOTHESIS_PROFILE", raising=False)

    # 1. Cold run executes check.py once and writes cache
    ok1, detail1 = verify_mod.check_layer_3(use_cache=True, root=repo, cache_path=cache_path)
    assert ok1 is True, detail1
    assert len(runs_log.read_text(encoding="utf-8").splitlines()) == 1
    assert cache_path.is_file()

    # 2. Warm repeat on identical state hits cache and skips check.py
    ok2, detail2 = verify_mod.check_layer_3(use_cache=True, root=repo, cache_path=cache_path)
    assert ok2 is True
    assert "cached for verified tree" in detail2
    assert len(runs_log.read_text(encoding="utf-8").splitlines()) == 1

    # 3. Source edit invalidates cache immediately
    (repo / "src" / "mod.py").write_text("VALUE = 2\n", encoding="utf-8")
    ok3, _ = verify_mod.check_layer_3(use_cache=True, root=repo, cache_path=cache_path)
    assert ok3 is True
    assert len(runs_log.read_text(encoding="utf-8").splitlines()) == 2

    # 4. New root conftest.py invalidates cache
    (repo / "conftest.py").write_text("# hook\n", encoding="utf-8")
    ok4, _ = verify_mod.check_layer_3(use_cache=True, root=repo, cache_path=cache_path)
    assert ok4 is True
    assert len(runs_log.read_text(encoding="utf-8").splitlines()) == 3

    # 5. Git ref change invalidates cache
    subprocess.run(
        ["git", "commit", "--allow-empty", "-m", "bump"], cwd=repo, check=True, capture_output=True
    )
    ok5, _ = verify_mod.check_layer_3(use_cache=True, root=repo, cache_path=cache_path)
    assert ok5 is True
    assert len(runs_log.read_text(encoding="utf-8").splitlines()) == 4

    # 6. Env var change invalidates cache
    monkeypatch.setenv("HYPOTHESIS_PROFILE", "deep")
    ok6, _ = verify_mod.check_layer_3(use_cache=True, root=repo, cache_path=cache_path)
    assert ok6 is True
    assert len(runs_log.read_text(encoding="utf-8").splitlines()) == 5

    # 7. --no-cache / SANDCASTLE_VERIFY_NO_CACHE=1 forces execution
    ok7, detail7 = verify_mod.check_layer_3(use_cache=False, root=repo, cache_path=cache_path)
    assert ok7 is True
    assert "cached" not in detail7
    assert len(runs_log.read_text(encoding="utf-8").splitlines()) == 6

    monkeypatch.setenv("SANDCASTLE_VERIFY_NO_CACHE", "1")
    ok8, detail8 = verify_mod.check_layer_3(use_cache=True, root=repo, cache_path=cache_path)
    assert ok8 is True
    assert "cached" not in detail8
    assert len(runs_log.read_text(encoding="utf-8").splitlines()) == 7
    monkeypatch.delenv("SANDCASTLE_VERIFY_NO_CACHE")

    # 8. Corrupt cache JSON recovers cleanly
    cache_path.write_text("{not valid json", encoding="utf-8")
    ok9, _ = verify_mod.check_layer_3(use_cache=True, root=repo, cache_path=cache_path)
    assert ok9 is True
    assert len(runs_log.read_text(encoding="utf-8").splitlines()) == 8
    assert json.loads(cache_path.read_text(encoding="utf-8"))["passed"] is True


def test_verify_layer_3_failure_never_caches_and_non_git_fails_closed(tmp_path: Path) -> None:
    repo, runs_log = _init_stub_verify_repo(tmp_path / "fail", exit_code=1)
    cache_path = repo / ".sandcastle" / ".cache" / "verify-check-cache.json"

    ok, detail = verify_mod.check_layer_3(use_cache=True, root=repo, cache_path=cache_path)
    assert ok is False
    assert "failed" in detail
    assert not cache_path.exists()
    assert len(runs_log.read_text(encoding="utf-8").splitlines()) == 1

    # Non-git directory fails closed (always runs check.py, never caches)
    non_git, ng_log = _init_stub_verify_repo(tmp_path / "nongit", exit_code=0, git_init=False)
    ng_cache = non_git / ".sandcastle" / ".cache" / "verify-check-cache.json"
    assert verify_mod.check_layer_3(use_cache=True, root=non_git, cache_path=ng_cache)[0] is True
    assert verify_mod.check_layer_3(use_cache=True, root=non_git, cache_path=ng_cache)[0] is True
    assert not ng_cache.exists()
    assert len(ng_log.read_text(encoding="utf-8").splitlines()) == 2


def test_verify_layer_3_cache_invalidates_on_runtime_env_and_gitignored_files(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo, runs_log = _init_stub_verify_repo(tmp_path / "ignored_env")
    (repo / ".gitignore").write_text(
        ".sandcastle/\n.coverage*\n*_local.py\nruff.toml\n",
        encoding="utf-8",
    )
    subprocess.run(["git", "add", ".gitignore"], cwd=repo, check=True, capture_output=True)
    subprocess.run(
        ["git", "commit", "-m", "ignore local test and ruff"],
        cwd=repo,
        check=True,
        capture_output=True,
    )
    (repo / "tests").mkdir(parents=True, exist_ok=True)
    cache_path = repo / ".sandcastle" / ".cache" / "verify-check-cache.json"
    env_cases = (
        ("PYTEST_DISABLE_PLUGIN_AUTOLOAD", "1"),
        ("PYTEST_PLUGINS", "custom_plugin"),
        ("COVERAGE_FILE", ".coverage.custom"),
        ("COVERAGE_RCFILE", ".coveragerc.custom"),
        ("PYTHONUTF8", "1"),
        ("PYTHONNOUSERSITE", "1"),
        ("PYTHONIOENCODING", "ascii"),
    )
    for env_key, _ in env_cases:
        monkeypatch.delenv(env_key, raising=False)

    ok1, _ = verify_mod.check_layer_3(use_cache=True, root=repo, cache_path=cache_path)
    assert ok1 is True
    assert len(runs_log.read_text(encoding="utf-8").splitlines()) == 1

    expected_runs = 1
    for env_key, env_val in env_cases:
        monkeypatch.setenv(env_key, env_val)
        ok, _ = verify_mod.check_layer_3(use_cache=True, root=repo, cache_path=cache_path)
        assert ok is True
        expected_runs += 1
        assert len(runs_log.read_text(encoding="utf-8").splitlines()) == expected_runs

    # Gitignored tests/*.py file still invalidates cache
    (repo / "tests" / "test_extra_local.py").write_text(
        "def test_ok() -> None:\n    assert 1 == 1\n",
        encoding="utf-8",
    )
    ok_test, _ = verify_mod.check_layer_3(use_cache=True, root=repo, cache_path=cache_path)
    assert ok_test is True
    expected_runs += 1
    assert len(runs_log.read_text(encoding="utf-8").splitlines()) == expected_runs

    # Gitignored root tool config (ruff.toml) still invalidates cache
    (repo / "ruff.toml").write_text("line-length = 100\n", encoding="utf-8")
    ok_ruff, _ = verify_mod.check_layer_3(use_cache=True, root=repo, cache_path=cache_path)
    assert ok_ruff is True
    expected_runs += 1
    assert len(runs_log.read_text(encoding="utf-8").splitlines()) == expected_runs


def test_verify_cache_fails_closed_when_git_missing_on_path(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo, runs_log = _init_stub_verify_repo(tmp_path / "no_git")
    cache_path = repo / ".sandcastle" / ".cache" / "verify-check-cache.json"
    empty_bin = tmp_path / "empty_bin"
    empty_bin.mkdir()

    monkeypatch.setenv("PATH", str(empty_bin))
    assert verify_cache_mod.compute_verify_fingerprint(repo) is None

    ok1, detail1 = verify_mod.check_layer_3(use_cache=True, root=repo, cache_path=cache_path)
    ok2, detail2 = verify_mod.check_layer_3(use_cache=True, root=repo, cache_path=cache_path)
    assert ok1 is True and ok2 is True
    assert "cached" not in detail1 and "cached" not in detail2
    assert not cache_path.exists()
    assert len(runs_log.read_text(encoding="utf-8").splitlines()) == 2


def test_verify_layer_3_invalidates_on_fixtures_pyi_symlinks_and_extra_env(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo, runs_log = _init_stub_verify_repo(tmp_path / "sym_fix")
    (repo / ".gitignore").write_text(
        ".sandcastle/\n.coverage*\n*_local.json\n*.pyi\n*_local.py\nsymdir_local/\n",
        encoding="utf-8",
    )
    (repo / ".git" / "info" / "exclude").write_text(
        "tests/fixtures/excluded_dir/\n", encoding="utf-8"
    )
    (repo / "tests" / "fixtures" / "excluded_dir").mkdir(parents=True, exist_ok=True)
    subprocess.run(["git", "add", ".gitignore"], cwd=repo, check=True, capture_output=True)
    subprocess.run(
        ["git", "commit", "-m", "ignore rules"], cwd=repo, check=True, capture_output=True
    )

    extra_env = (
        ("PYTHONWARNINGS", "error"),
        ("PYTHONDONTWRITEBYTECODE", "1"),
        ("COVERAGE_PROCESS_START", "pyproject.toml"),
        ("GIT_CONFIG_GLOBAL", str(tmp_path / "empty.gitconfig")),
        ("GIT_CONFIG_NOSYSTEM", "1"),
    )
    for key, _ in extra_env:
        monkeypatch.delenv(key, raising=False)

    cache_path = repo / ".sandcastle" / ".cache" / "verify-check-cache.json"

    def expect_miss() -> None:
        prior = len(runs_log.read_text(encoding="utf-8").splitlines()) if runs_log.exists() else 0
        ok, detail = verify_mod.check_layer_3(use_cache=True, root=repo, cache_path=cache_path)
        assert ok is True and "cached" not in detail
        assert len(runs_log.read_text(encoding="utf-8").splitlines()) == prior + 1
        ok_hit, detail_hit = verify_mod.check_layer_3(
            use_cache=True, root=repo, cache_path=cache_path
        )
        assert ok_hit is True and "cached for verified tree" in detail_hit
        assert len(runs_log.read_text(encoding="utf-8").splitlines()) == prior + 1

    expect_miss()
    for key, val in extra_env:
        monkeypatch.setenv(key, val)
        expect_miss()
        monkeypatch.delenv(key, raising=False)
        expect_miss()

    # 1. Gitignored tests/fixtures/**/*.json (.gitignore and .git/info/exclude)
    (repo / "tests" / "fixtures" / "pii_local.json").write_text('{"k": 1}\n', encoding="utf-8")
    expect_miss()
    (repo / "tests" / "fixtures" / "excluded_dir" / "item.json").write_text(
        '{"k": 2}\n', encoding="utf-8"
    )
    expect_miss()

    # 2. Gitignored *.pyi stub under _SCAN_DIRS
    (repo / "src" / "mod.pyi").write_text("VALUE: int\n", encoding="utf-8")
    expect_miss()

    # 3. Symlinked .py file target mutation and dangling target transition
    ext_file = tmp_path / "ext_test.py"
    ext_file.write_text("def test_sym() -> None:\n    assert 1 == 1\n", encoding="utf-8")
    os.symlink(ext_file, repo / "tests" / "test_sym_local.py")
    expect_miss()
    ext_file.write_text("def test_sym() -> None:\n    assert 1 == 2\n", encoding="utf-8")
    expect_miss()
    ext_file.unlink()
    expect_miss()

    # 4. Gitignored symlinked directory + symlink cycle back into tests/
    ext_dir = tmp_path / "ext_dir"
    ext_dir.mkdir()
    (ext_dir / "test_sub.py").write_text(
        "def test_sub() -> None:\n    assert 2 == 2\n", encoding="utf-8"
    )
    os.symlink(repo / "tests", ext_dir / "loop_back", target_is_directory=True)
    os.symlink(ext_dir, repo / "tests" / "symdir_local", target_is_directory=True)
    expect_miss()
    (ext_dir / "test_sub.py").write_text(
        "def test_sub() -> None:\n    assert 2 == 3\n", encoding="utf-8"
    )
    expect_miss()
