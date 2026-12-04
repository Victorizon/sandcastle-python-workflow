---
name: workflow-coach
description: "Interactive Workflow Coach that inspects live repo state via `.sandcastle/coach.ts` and gives concise, PM-first next steps."
---

# Workflow Coach

1. **Always run the deterministic coach CLI first** (never guess ticket states or report paths):
   ```bash
   npm --prefix .sandcastle run coach -- --context "<brief summary of user intent>"
   ```
2. **Present the recommended next step** using `coach` output plus `AGENTS.md` guardrails (e.g., `$grill-me` → `$to-spec` → `$to-tickets` → `npm --prefix .sandcastle run start -- --goal <slug>`, `$deep-research`, `prototype`, `diagnose -- --trends`, or `upstream_report.py`).
3. **Include at most one concise workflow tip** matched to the user's current task.

## Tone & Rules

- Write in **plain English for a Product Manager** (3–6 crisp bullets + exact copy-pasteable commands).
- Never load this skill inside autonomous Docker worker prompts.
