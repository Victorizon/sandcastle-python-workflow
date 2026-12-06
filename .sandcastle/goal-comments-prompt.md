# TASK

You are performing the **Goal Closeout Decision-Comments Pass** for completed goal `{{GOAL_ID}}` (diff range `{{BASE_REF}}..HEAD`).

Add concise inline code comments explaining **non-obvious design, business, or fail-closed decisions** in the production code changed during this goal so future maintainers understand *why* those choices were made.

# CONTEXT

<goal-diff-stat>

{{DIFF_STAT}}

</goal-diff-stat>

<goal-commits>

{{COMMITS_SUMMARY}}

</goal-commits>

<changed-code-diff>

{{CHANGED_DIFF}}

</changed-code-diff>

<changed-files>

!`python -c 'import pathlib, subprocess, sys; base = sys.argv[1]; files = subprocess.check_output(["git", "diff", "--name-only", f"{base}..HEAD", "--", "src/"], text=True).splitlines() or subprocess.check_output(["git", "diff", "--name-only", f"{base}..HEAD", "--", "*.py"], text=True).splitlines(); txt = "\n\n".join(f"=== {f} ===\n" + "\n".join(f"{i}: {l}" for i, l in enumerate(pathlib.Path(f).read_text(encoding="utf-8").splitlines(), 1)) for f in files if f.endswith(".py") and pathlib.Path(f).is_file()); print((txt[:12000] + "\n... (truncated)") if len(txt) > 12000 else (txt or "(none)"))' "{{BASE_REF}}"`

</changed-files>

# STRICT RULES (COMMENT-ONLY — ZERO BEHAVIOR CHANGES)

1. **Comments ONLY:** Add short, high-signal `# ...` comments (1–2 lines each) explaining **why** a non-obvious rule, boundary, fallback, or invariant exists (e.g., `# Fail closed on unknown risk tier per ADR-0002 to prevent silent auto-approval`). Keep every modified line `<= 100` characters to satisfy Ruff formatting (you already have line-numbered `<changed-files>` above — check column lengths visually without running shell commands).
2. **NEVER narrate obvious syntax** (e.g., never write `# Loop over items` or `# Return result`).
3. **ZERO executable code changes:** Do NOT alter logic, variable names, imports, docstrings/AST, formatting, tests, fixtures, or harness files.
4. **No shell or read calls needed:** Do NOT call `Bash`, `Read`, `cat`, `awk`, or run `scripts/check.py`, `pytest`, `git add`, or `git commit` inside the container — apply your `Edit`s directly from the pre-loaded context above. The host orchestrator mechanically verifies AST parity, runs formatting/ratchet/`test_guard`, and commits cleanly after you exit.
5. Once your comment edits are saved to disk, immediately output `<promise>COMPLETE</promise>`.
