"""Binary workflow readiness verifier (`python scripts/verify_workflow_ready.py`).

Checks all 5 structural & runtime layers of the Matt Pocock + Sandcastle workflow
deterministically so you know with 100% certainty when setup is ready to ship code.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from verify_cache import (
    CACHE_REL_PATH,
    compute_verify_fingerprint,
    read_cached_pass,
    write_cached_pass,
)

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_DOCKER_IMAGE = os.environ.get("SANDCASTLE_IMAGE", "sandcastle:python-codex")


def _exists_all(paths: list[str], root: Path = ROOT) -> tuple[bool, str]:
    missing = [p for p in paths if not (root / p).exists()]
    if missing:
        return False, f"missing: {', '.join(missing)}"
    return True, f"all {len(paths)} required file(s) present"


def check_layer_1() -> tuple[bool, str]:
    ok, msg = _exists_all(
        [
            "AGENTS.md",
            "docs/agents/issue-tracker.md",
            "docs/agents/triage-labels.md",
            "docs/agents/domain.md",
        ]
    )
    if not ok:
        return False, msg
    agents_text = (ROOT / "AGENTS.md").read_text(encoding="utf-8")
    lines = len(agents_text.splitlines())
    if lines > 120:
        return False, f"AGENTS.md too large ({lines} lines; keep <= 120 lines)"
    required_markers = ["## Agent skills", "2-strike retry ceiling", "Fresh subagent contexts"]
    missing_markers = [m for m in required_markers if m not in agents_text]
    if missing_markers:
        return False, f"AGENTS.md missing guardrails: {', '.join(missing_markers)}"
    return True, f"AGENTS.md lean ({lines} lines) + Codex guardrails + docs/agents/* configured"


def check_layer_2() -> tuple[bool, str]:
    return _exists_all(
        [
            "GLOSSARY.md",
            "CODING_STANDARDS.md",
            ".out-of-scope/README.md",
            "docs/adr/0001-external-client-adapter-boundary.md",
            "docs/adr/0002-fail-closed-decisions.md",
        ]
    )


def check_layer_3(
    use_cache: bool = True,
    root: Path = ROOT,
    cache_path: Path | None = None,
) -> tuple[bool, str]:
    ok, msg = _exists_all(
        [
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
            "scripts/check.py",
            "LEGACY_REFACTORING_PLAYBOOK.md",
        ],
        root=root,
    )
    if not ok:
        return False, msg

    no_cache_env = os.environ.get("SANDCASTLE_VERIFY_NO_CACHE", "").strip().lower() in {
        "1",
        "true",
        "yes",
    }
    cache_enabled = use_cache and not no_cache_env
    effective_cache = cache_path or (root / CACHE_REL_PATH)
    pre_fp = compute_verify_fingerprint(root) if cache_enabled else None
    if pre_fp is not None and read_cached_pass(effective_cache, pre_fp):
        return (
            True,
            "`python scripts/check.py` (all 6 Python gates) PASSED "
            f"(cached for verified tree {pre_fp[:12]})",
        )

    proc = subprocess.run(
        [sys.executable, "scripts/check.py"],
        cwd=root,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
    )
    if proc.returncode != 0:
        tail = "\n".join((proc.stdout + "\n" + proc.stderr).strip().splitlines()[-8:])
        return False, f"`python scripts/check.py` failed:\n{tail}"

    if pre_fp is not None:
        post_fp = compute_verify_fingerprint(root)
        if post_fp == pre_fp:
            write_cached_pass(effective_cache, pre_fp)

    return True, "`python scripts/check.py` (all 6 Python gates) PASSED"


def check_layer_4() -> tuple[bool, str]:
    ok, msg = _exists_all(
        [
            "scripts/local_tracker.py",
            ".github/PULL_REQUEST_TEMPLATE.md",
            ".github/workflows/ci.yml",
            ".github/workflows/ratchet-shrink.yml",
            "docs/agents/issue-tracker.github.md",
        ]
    )
    if not ok:
        return False, msg
    proc = subprocess.run(
        [
            sys.executable,
            "scripts/local_tracker.py",
            "list",
            "--status",
            "ready-for-agent",
            "--json",
        ],
        cwd=ROOT,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
    )
    if proc.returncode != 0:
        return False, f"local_tracker.py failed: {proc.stderr.strip()}"
    return True, "local tracker CLI + PR rubric + GitHub CI/ratchet-shrink switchover files ready"


def _check_agent_auth() -> tuple[bool, str]:
    home = os.environ.get("HOME") or os.environ.get("USERPROFILE")
    if not home:
        return False, "HOME/USERPROFILE env var unset"
    home_path = Path(home)
    agent = os.environ.get("SANDCASTLE_AGENT", "").strip().lower()
    codex_ok = (home_path / ".codex" / "auth.json").is_file()
    claude_ok = (
        (home_path / ".claude" / ".credentials.json").is_file()
        or bool(os.environ.get("CLAUDE_CODE_OAUTH_TOKEN"))
        or (ROOT / ".sandcastle" / ".env").is_file()
    )
    if agent == "claude":
        if claude_ok:
            return True, "Claude Code auth present"
        return False, "SANDCASTLE_AGENT=claude but Claude credentials are missing"
    if codex_ok:
        return True, "Codex auth present"
    if claude_ok:
        return True, "Claude Code auth present"
    return (
        False,
        f"missing {home_path / '.codex' / 'auth.json'} (run `codex login` or configure Claude)",
    )


def _check_node_runtime() -> tuple[bool, str]:
    if shutil.which("node") is None:
        return False, "node CLI not found in PATH (install Node.js >= 20)"
    node_ver = subprocess.run(
        ["node", "--version"],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
    )
    match = re.search(r"v?(\d+)\.", node_ver.stdout)
    if not match or int(match.group(1)) < 20:
        return False, f"Node.js >= 20 required (found {node_ver.stdout.strip() or 'unknown'})"
    if not (ROOT / ".sandcastle" / "node_modules").exists():
        return False, "missing .sandcastle/node_modules (run `npm --prefix .sandcastle ci`)"
    return True, f"Node {node_ver.stdout.strip()}"


def _check_docker_runtime() -> tuple[bool, str]:
    if shutil.which("docker") is None:
        return False, "docker CLI not found in PATH"
    docker_info = subprocess.run(
        ["docker", "info"],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
    )
    if docker_info.returncode != 0:
        return False, "Docker daemon not reachable (enable WSL2 integration in Docker Desktop)"
    img_check = subprocess.run(
        ["docker", "image", "inspect", DEFAULT_DOCKER_IMAGE],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
    )
    if img_check.returncode != 0:
        return (
            False,
            f"Docker image `{DEFAULT_DOCKER_IMAGE}` not built "
            f"(run `docker build -f .sandcastle/Dockerfile -t {DEFAULT_DOCKER_IMAGE} .`)",
        )
    return True, "Docker image READY"


def _check_sandcastle_runtime() -> tuple[bool, str]:
    parts: list[str] = []
    for check_fn in (_check_node_runtime, _check_agent_auth, _check_docker_runtime):
        ok, msg = check_fn()
        if not ok:
            return False, msg
        parts.append(msg)
    return True, "Sandcastle files + " + " + ".join(parts)


def check_layer_5(skip_runtime: bool) -> tuple[bool, str]:
    ok, msg = _exists_all(
        [
            ".sandcastle/Dockerfile",
            ".sandcastle/package.json",
            ".sandcastle/tsconfig.json",
            ".sandcastle/temporal-run.ts",
            ".sandcastle/goal-closeout.ts",
            ".sandcastle/goal-closeout-prompt.md",
            ".sandcastle/goal-comments-prompt.md",
            ".sandcastle/temporal-workflows.ts",
            ".sandcastle/temporal-activities.ts",
            ".sandcastle/temporal-strategist.ts",
            ".sandcastle/notify-operator.ts",
            ".sandcastle/strategist-prompt.md",
            ".sandcastle/agent-factory.ts",
            ".sandcastle/preflight.ts",
            ".sandcastle/resilience.ts",
            ".sandcastle/resilience.test.ts",
            ".sandcastle/diagnostics.ts",
            ".sandcastle/diagnostics.test.ts",
            ".sandcastle/pow-verifier.ts",
            ".sandcastle/pow-verifier.test.ts",
            ".sandcastle/pow-slice-prompt.md",
            ".sandcastle/pow-merge-prompt.md",
            ".sandcastle/drift-watchdog.ts",
            ".sandcastle/drift-watchdog.test.ts",
            ".sandcastle/dashboard.ts",
            ".sandcastle/pm-report.ts",
            ".sandcastle/coach.ts",
            ".sandcastle/coach.test.ts",
            ".agents/skills/workflow-coach/SKILL.md",
            "docs/MULTI_ROUND_CASSETTE_PATTERN.md",
            "docs/specs/TEMPLATE.md",
            "docs/specs/order-triage-example.md",
            ".sandcastle/prototype.ts",
            ".sandcastle/prototype-handoff.ts",
            ".sandcastle/prototype-handoff.test.ts",
            ".sandcastle/scope-guard.ts",
            ".sandcastle/scope-guard.test.ts",
            ".sandcastle/prototype-variant-prompt.md",
            ".sandcastle/prototype-judge-prompt.md",
            ".sandcastle/autonomy-modes.test.ts",
            ".sandcastle/implement-prompt.md",
            ".sandcastle/fix-prompt.md",
            ".sandcastle/review-prompt.md",
            ".sandcastle/decompose-prompt.md",
            ".sandcastle/merge-prompt.md",
        ]
    )
    if not ok:
        return False, msg
    if skip_runtime:
        return True, "Sandcastle files present (runtime Docker/auth check skipped via --offline)"
    return _check_sandcastle_runtime()


def main() -> int:
    parser = argparse.ArgumentParser(description="Verify Matt Pocock workflow readiness")
    parser.add_argument(
        "--offline",
        action="store_true",
        help="Skip live Docker daemon & agent auth runtime checks",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        help="Emit machine-readable JSON readiness report",
    )
    parser.add_argument(
        "--no-cache",
        action="store_true",
        help="Bypass verified-state cache and always run scripts/check.py",
    )
    args = parser.parse_args()

    with ThreadPoolExecutor(max_workers=5) as pool:
        f1 = pool.submit(check_layer_1)
        f2 = pool.submit(check_layer_2)
        f3 = pool.submit(check_layer_3, not args.no_cache)
        f4 = pool.submit(check_layer_4)
        f5 = pool.submit(check_layer_5, args.offline)
        checks = [
            ("Layer 1 — Harness & Loop Guards", f1.result()),
            ("Layer 2 — Domain & Standards Docs", f2.result()),
            ("Layer 3 — Brake 1 (6-Gate Python Verification)", f3.result()),
            ("Layer 4 — Tracker, PR Rubric & GitHub CI Templates", f4.result()),
            ("Layer 5 — Sandcastle Codex Orchestrator", f5.result()),
        ]

    all_passed = all(passed for _, (passed, _) in checks)
    if args.json:
        payload = {
            "ready": all_passed,
            "layers": [
                {"name": name, "passed": passed, "detail": detail}
                for name, (passed, detail) in checks
            ],
        }
        print(json.dumps(payload, indent=2))
        return 0 if all_passed else 1

    print("=== Workflow Readiness Report ===\n")
    for name, (passed, detail) in checks:
        tag = "[PASS]" if passed else "[FAIL]"
        print(f"{tag} {name}\n       {detail}")

    status_line = (
        "WORKFLOW READY — start shipping code."
        if all_passed
        else "WORKFLOW NOT READY — fix [FAIL] items above."
    )
    print(f"\n{status_line}")
    return 0 if all_passed else 1


if __name__ == "__main__":
    raise SystemExit(main())
