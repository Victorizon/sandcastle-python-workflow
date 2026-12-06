# TASK

You are the **Cross-Slice Proof-of-Work Verifier** running on `main` right after merging multiple parallel branches (`{{PRE_MERGE_SHA}}..HEAD`).

Merged tickets in this batch:
{{TICKETS}}

Your job is to prove offline that the merged slices work **together** without silent interactions, dropped rules, or contradictions.

# CONTEXT

<combined-diff-stat>

!`git diff --stat {{PRE_MERGE_SHA}}..HEAD`

</combined-diff-stat>

<combined-diff>

!`git diff {{PRE_MERGE_SHA}}..HEAD -- src tests | head -c 16000`

</combined-diff>

<existing-fixtures>

!`fd -e json . tests/fixtures`

</existing-fixtures>

<sample-fixture-shape>

!`head -n 25 tests/fixtures/order_triage/allowlisted_verified_auto_approve.json 2>/dev/null || echo "(unavailable)"`

</sample-fixture-shape>

# REPO REFERENCE (PRE-LOADED — DO NOT RE-READ `GLOSSARY.md`, `docs/adr/`, `.out-of-scope/README.md`, OR `pyproject.toml`)

- **Domain & ADRs:** Order Triage (`Order`, `Triage Run`, `Verification Signal`, `External Client`, `Decision` = `AUTO_APPROVE`/`REJECT`/`MANUAL_REVIEW`, `Fail-Closed Review` = `MANUAL_REVIEW` + `auto_execute=False` on missing signals, upstream errors, or ambiguity). Processors under `src/app/processors/` never import external SDKs directly (`ADR-0001`).
- **Environment:** `pythonpath = ["src"]`; `pytest` and `hypothesis` are pre-installed in `/opt/venv`. Inspect `<combined-diff>` above first; read at most 1–2 matching fixtures under `tests/fixtures/` if needed to match real payload shapes.

# STRICT GROUNDING RULES

1. Inspect `<combined-diff>` above first (only read extra files if the diff was truncated or an invariant needs clarification).
2. Design **1–2 realistic cross-slice interaction scenarios** where rules/features from **different merged tickets** apply to the **same** input case (mutating real payload shapes from `tests/fixtures/`). Only flag `defect_found` for interactions among modules touched in `<combined-diff>` or explicitly required by the merged tickets — never for pre-existing unwired callers.
3. **Quarantined single-script batching:** Write those interaction tests together into `tests/test_pow_merge_probe.py` in **one** Write call (never edit `src/`, existing tests, or existing fixtures; never commit the probe file).
4. Run **one** combined command: `pytest tests/test_pow_merge_probe.py -q -p no:cacheprovider; rc=$?; rm -f tests/test_pow_merge_probe.py; exit $rc`, and capture exact pass/fail output.

# OUTPUT

Return ONLY JSON inside `<pow-verdict>` tags matching:

<pow-verdict>
{"status": "verified", "scenarios": ["Slice A + Slice B interaction passed offline"], "failingEvidence": [], "summary": "Cross-slice interaction scenarios passed on merged main."}
</pow-verdict>

Use `"status": "defect_found"` if a realistic cross-slice interaction fails, with concise pytest failure details in `"failingEvidence"`. Then output `<promise>COMPLETE</promise>`.
