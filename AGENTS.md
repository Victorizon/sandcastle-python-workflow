# AGENTS.md

Lean navigation map for coding agents. Mechanical rules live in `scripts/check.py`; review-only style judgement lives in `CODING_STANDARDS.md`.

## Agent skills

- **Issue tracker:** `docs/agents/issue-tracker.md` (GitHub switchover: `docs/agents/issue-tracker.github.md`)
- **Triage labels:** `docs/agents/triage-labels.md`
- **Domain docs:** `GLOSSARY.md` + `docs/adr/` (see `docs/agents/domain.md`)

## Codex & Loop Guardrails

- **Fresh subagent contexts:** Always start every subagent fresh; never fork parent conversation history.
- **Bounded grilling:** In `$grill-me` / `$grill-with-docs`, ask at most 3 batches (<= 5 questions each). Always ask about **(1) out of scope (`OUT-*`)**, **(2) depth/generalization ceilings**, and **(3) effort level** (`minimal | standard | thorough`).
- **Post-grill prior-art gate:** Recommend `researchDepth` (`fast | standard | deep | deep-synthesis`) for confirmation; skip only for bug fixes, repo-context-only changes, or small internal refactors.
- **Skill & handoff boundaries:** Run `$diagnosing-bugs` only on actual defects/regressions. Stop interactive chat after `$grill-me` → `$to-spec` → `$to-tickets` and commit `.scratch/`; **do NOT default to `$implement-spec`** — hand off to `npm --prefix .sandcastle run start -- --goal <slug>`.
- **Right-sized slices:** Target <= 3 files, <= 200 diff lines, <= 5 acceptance criteria per ticket.
- **2-strike retry ceiling:** In interactive sessions, if `python scripts/check.py` fails twice on the same gate after two distinct fixes, stop, summarize the blocker, set `ready-for-human`, and hand back control.
- **Effort & review split:** Default `medium` effort (`high` only for `$code-review`, research, or complex debugging). Never load `CODING_STANDARDS.md` during normal implementation.

## Verification & Navigation

- **Verify:** `python scripts/check.py` | **Board:** `python scripts/local_tracker.py board` | **Coach:** `npm --prefix .sandcastle run coach`
- **Rejected ideas:** Check `.out-of-scope/` before proposing architectural changes.
- **Past run memory:** `rg -n '<term>' .sandcastle/logs/memory/` (`npm --prefix .sandcastle run diagnose -- --trends` for cross-run trends).

## Communication Style (PM-First)

- Lead with plain English for a Product Manager: **(1) observable user/business impact, (2) what was verified, (3) risks or decisions needed**. No unexplained jargon or vague hand-waving; keep code symbols/paths brief at the bottom unless asked.
