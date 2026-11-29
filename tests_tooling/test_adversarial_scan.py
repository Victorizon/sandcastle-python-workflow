"""Unit tests for the deterministic Adversarial Scan Runner (`scripts/adversarial_scan.py`)."""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SCAN = ROOT / "scripts" / "adversarial_scan.py"


def test_adversarial_scan_passes_on_real_repo() -> None:
    res = subprocess.run(
        [sys.executable, str(SCAN), "--root", str(ROOT), "--base", "main"],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=False,
    )
    assert res.returncode == 0, res.stdout + res.stderr
    assert "Deterministic Adversarial Scan" in res.stdout
    assert "[PASS] diff-cover:" in res.stdout
    assert "[PASS] crosshair:" in res.stdout


def test_adversarial_scan_skips_diff_cover_without_src(tmp_path: Path) -> None:
    """Regression test for Issue #38: notebook-only / no-src repos skip diff-cover cleanly."""
    repo = tmp_path / "notebook_repo"
    (repo / "tests").mkdir(parents=True)
    (repo / "tests" / "test_basic.py").write_text(
        "def test_ok() -> None:\n    assert 1 + 1 == 2\n",
        encoding="utf-8",
    )
    for git_args in (
        ["init", "-b", "main"],
        ["config", "user.email", "test@example.com"],
        ["config", "user.name", "Test"],
        ["add", "-A"],
        ["commit", "-m", "init"],
    ):
        subprocess.run(["git", *git_args], cwd=repo, check=True, capture_output=True)

    res = subprocess.run(
        [sys.executable, str(SCAN), "--root", str(repo), "--base", "main"],
        cwd=repo,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
    )
    assert res.returncode == 0, res.stdout + res.stderr
    assert "[PASS] diff-cover: skipped (no `src/` directory)" in res.stdout
