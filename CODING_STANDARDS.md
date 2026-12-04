# Coding Standards (Reviewer-Only Judgement Guide)

> Read by fresh-context `$code-review` and Sandcastle Reviewer agents — **not** during normal implementation. Mechanical checks (`ruff`, `pyright`, `import-linter`, `ratchet.py`, `test_guard.py`, `mutation_check.py`, `adversarial_scan.py`) are enforced automatically by CI and omitted here.

## 1. Fail-Closed & Domain Safety (Blocking)

- **Fail closed on ambiguity:** Missing signals, partial responses, timeouts, or unexpected enum/string values must return `Decision.MANUAL_REVIEW` (`auto_execute=False`) with a clear structured reason.
- **One-Way Door isolation:** Keep automated state-mutating actions (`auto_execute=True`) cleanly separated from pure signal evaluation so decisions can be dry-run audited.
- **No silent swallowing:** Catch explicit boundary errors (`ExternalClientError`), record structured context, and fail closed.

## 2. Deep Modules & Clean Boundaries

- **Deep over shallow:** Prefer one cohesive processor module with a narrow public entry point over fragmented helper chains or pass-through wrappers.
- **Typed domain boundaries:** Parse raw external dicts into frozen dataclasses inside `src/app/adapters/`; processors operate on domain types (`OrderRecord`, `VerificationSignal`, `Decision`).
- **No speculative generality:** Reject abstract base hierarchies, plugin registries, or flags outside the ticket spec.

## 3. Behavioral Testing Judgement

- **Public seams only:** Test through the processor entry point using `FakeExternalClient` and anonymized replay fixtures — never mock internal helpers.
- **No tautological assertions:** Assert explicit requirement-derived literals, never recomputed production helpers.
- **Four-case + fuzz coverage:** Every new/modified rule covers confirmed `REJECT`, confirmed `AUTO_APPROVE`, missing/incomplete signals → `MANUAL_REVIEW`, `ExternalClientError` → `MANUAL_REVIEW`, and a Hypothesis `@given` fail-closed property test.

## 4. Readability

- Prefer flat control flow with early returns and exact `GLOSSARY.md` vocabulary. Keep functions focused (<= 50 lines) and modules cohesive (<= 300 lines).
