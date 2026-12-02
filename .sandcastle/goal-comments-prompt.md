# TASK

You are performing the **Goal Closeout Decision-Comments Pass** for completed goal `{{GOAL_ID}}` (diff range `{{BASE_REF}}..HEAD`).

Add concise inline code comments explaining **non-obvious design, business, or fail-closed decisions** in the production code changed during this goal so future maintainers understand *why* those choices were made.

# CONTEXT

<goal-diff-stat>

!`git diff --stat {{BASE_REF}}..HEAD`

</goal-diff-stat>

<goal-commits>

!`git log --oneline {{BASE_REF}}..HEAD`

</goal-commits>

# STRICT RULES (COMMENT-ONLY — ZERO BEHAVIOR CHANGES)

1. **Comments ONLY:** Add short, high-signal `# ...` comments (1–2 lines each) explaining **why** a non-obvious rule, boundary, fallback, or invariant exists (e.g., `# Fail closed on unknown risk tier per ADR-0002 to prevent silent auto-approval`).
2. **NEVER narrate obvious syntax** (e.g., never write `# Loop over items` or `# Return result`).
3. **ZERO executable code changes:** Do NOT alter logic, variable names, imports, formatting, tests, fixtures, or harness files.
4. **Verify mechanically:** Run `python scripts/check.py` before committing. If anything fails, revert your edit immediately.
5. Commit your comments with message `RALPH: Goal Closeout - add concise decision comments ({{GOAL_ID}})` and output `<promise>COMPLETE</promise>`.
