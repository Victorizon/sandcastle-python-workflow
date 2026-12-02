# Spec Contract: <Goal Title>

> Freeze this short contract right after `$grill-me` (15–30 lines max) under `docs/specs/<slug>.md`.
> Sandcastle's Scope Creep Guard automatically injects `REQ-*`, `INV-*`, and `OUT-*` into every Reviewer pass so agents stay anchored to your agreed boundaries.

## Requirements (What Must Be Built)
- **REQ-1:** <One observable behavior in plain language.>
- **REQ-2:** <Another concrete behavior or output format.>

## Safety Invariants (Must Always Hold)
- **INV-1:** <Fail-closed rule, e.g., never auto-execute when required verification signals are missing or errored.>
- **INV-2:** <Boundary rule, e.g., never crash on malformed input and never import third-party SDKs outside `src/app/adapters/`.>

## Explicit Non-Goals & Depth Ceiling (Out of Scope — Do Not Build)
- **OUT-1:** <Behavior, subsystem, or edge-case depth intentionally excluded from this goal.>
- **OUT-2:** <Explicit generalization ceiling — e.g., handle the documented cases cleanly and fail closed on deeper/unseen variants.>
- **Effort & Rigor Target:** `standard` *(choices: `minimal` = smallest working fix | `standard` = clean module + core edge cases | `thorough` = exhaustive edge-case coverage & hardening)*

## Prior-Art Research Gate (Mandatory Post-Grill)
- **Recommended Depth:** `standard` *(choices: `fast | standard | deep | deep-synthesis | skip` — user may override)*
- **Skip Justification (only if `skip`):** <Must be bug fix, repo-context-only domain rule, or small internal refactor.>
- **Prior-Art Verdict:** <`ADOPT | BORROW | BUILD` + 1-line summary>
