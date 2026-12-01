# Feature usage and verification yield from a supervised refactor

This audit follows one sustained notebook-only refactor across the classic Factory runner, the supervised Temporal runner, and a separate Prototype run. It measures recorded use, time, and findings. The project, domain, candidate identifiers, code, test data, and raw logs are omitted.

## What the sample says

- **Proof of Work and independent review found issues that the standard checks missed.** All 44 Temporal candidates passed deterministic verification. Proof of Work reported defects on 11. Independent review blocked 38, including 27 candidates whose Proof of Work status was `verified`.
- **The largest time costs came after implementation.** Fixer, independent review, and Proof of Work took about 144, 138, and 96 summed activity-minutes, respectively. Builder took about 42. A recorded rollback and repeated reuse of saved candidates show why recovery features can matter even when their activation counts are low.
- **The notebook shape left several checks inapplicable.** Source coverage, mutation, import boundaries, and source-only symbolic analysis saw no applicable code in this sample. The combined review post-check passed 44 times. The records give less visibility into which individual scanners ran and where they looked.
- **The Prototype run had one clear use.** Three variants were tried on one blocker. A selected variant went through the normal workflow and merged. The sample predates the supported promotion handoff in #67 and therefore cannot measure its adoption.

## Sample and counting rules

The classic sample comprises 17 retained traces containing a Planner span and 17 recorded run receipts across two local checkouts. Trace groups and receipts are counted separately. The matching totals do not establish a one-to-one mapping. The Temporal snapshot covers 20 retained executions, including four goals and 16 slices. Three goals had closed and one was active. Of the 16 slices, 14 had returned a result, one had failed, and one was active. There was also one separate Prototype run.

Classic counts refer to recorded phase spans. Temporal counts refer to scheduled activities and their terminal events at the audit cutoff. A completed activity may return an adverse result. A review round or probe scenario is an observation, and repeated rounds can rediscover the same issue. The 44 verification results carried 44 distinct candidate identities locally. Timing sums schedule-to-terminal durations for completed and timed-out activities, including any queueing and retries. The sums can overlap and are separate from elapsed project time. An unfinished activity contributes to the schedule count only.

The archive contains gaps. Some session transcripts failed to copy out of containers. A candidate reaches the Verifier after upstream work and checks, so the clean-pass rate is subject to selection effects. It also mixes workflow revisions and early setup failures. Inferences about features without reliable counters refer to this sample and require confirmation across projects before changing defaults.

## Supervised Temporal usage

| Feature | Recorded use | Outcome | Summed minutes / median minutes |
| --- | ---: | --- | ---: |
| Tracker graph load | 16 | All returned. Zero had a cycle flag. | <1 / <1 |
| Git reconciliation | 16 | Five found a saved candidate and 11 went to Builder. | <1 / <1 |
| Builder | 11 | All returned successful candidates. | 41.9 / 3.6 |
| Deterministic Verifier | 44 | All passed. Zero returned an explicit test-tamper block. | 25.8 / 0.5 |
| Proof of Work | 44 | 33 verified, 11 defect reports. The reports listed 165 scenario entries across all rounds. | 96.0 / 2.1 |
| Independent Reviewer | 44 | Six approved and 38 blocked. Three of 16 first rounds approved. | 137.5 / 3.0 |
| Reviewer post-check | 44 returned results | All passed the combined repository and adversarial scan check, including the 38 rejected by the reviewer. | Included in review |
| Fixer | 30 schedules | 28 returned, one timed out, and one was open at cutoff. One recorded schedule retried. Of those that returned, 27 reported success and one saved a commit at a tool cap. | 143.5 / 4.1 |
| Recovery Strategist | 17 | Nine autonomous retry recommendations, one autonomous split recommendation, and seven recommendations requiring a decision. | 9.0 / 0.6 |
| Workflow-dispatched Splitter | 1 | No split produced. Splits performed via the tracker are separate. | <1 / <1 |
| Batch merge and host verification | 6 | Six shipped tickets across six single-ticket batches. Zero rollbacks in this cohort. | 8.6 / 1.4 |
| Operator notification activity | 5 | Five returned. Receipt by a person or delivery to an external channel was outside the measured data. | <1 / <1 |
| Final goal gate | 0 scheduled at cutoff | The active goal still had work. | — |

Of the 28 Fixer activities that returned, 19 followed Reviewer findings and nine came from the Strategist. The 14 completed child executions included six ready-to-merge results and eight executions closed with `skip` signals. A skip could close a superseded attempt while the tracker ticket stayed open. The histories also retained five pause signals and three resumes. Some revisions projected child phases to the parent via signals. Five Strategist results recorded a decision-brief reference.

### Where finding counts differ

| Proof-of-Work result | Reviewer approved | Reviewer blocked |
| --- | ---: | ---: |
| Verified | 6 | 27 |
| Defect found | 0 | 11 |

This pairing measures agreement at the candidate level. It does not establish whether the two agents found the same defect. Review can also block on scope or budget. Four reviews carried a size-only flag in the retained mixed-version data. Record measured size and the specific finding alongside the flag so older routing decisions can be distinguished from actual overages. Under the newer size router, that measurement is already part of the decision.

## Classic Factory usage and rare recovery features

| Feature | Recorded phase spans | Outcome |
| --- | ---: | --- |
| Planner | 26 | 26 passed. The supervised Temporal cohort used tracker scheduling. |
| Builder | 30 | 26 passed, three failed, one decomposed. |
| Proof of Work | 26 | 11 passed and 15 logged non-pass outcomes. At least 11 of the 15 contained an infrastructure or availability indication. The remaining records lack a consistently structured diagnosis. |
| Reviewer | 56 | 11 passed, 37 failed, and eight escalated. Four adverse review details mentioned coverage in the notebook-only environment. |
| Fixer | 36 | 31 passed and five escalated. |
| Decomposition | 6 | One decomposed and five escalated. The same split appears in the Builder and Splitter records. Git history confirms an automatic split. |
| Merge phase | 9 | Nine phase passes. Host checks recorded the final outcome separately. |
| Host check | 9 | Eight passed and one rolled back. |
| Merge Proof of Work | 1 | One non-pass span. This check is intended for multi-ticket batches. |
| Post-merge audit | 1 | One passed. This is a separate phase from the ordinary host check. |

The 17 classic receipts reported zero test-tamper blocks and zero drift auto-splits. The drift counter disagrees with the verified automatic split, so it is unreliable as a removal signal. The user-facing summary also consistently recorded blocked or running states in this sample. Git and the host gate establish which work shipped. This is a reason to reconcile receipts with the actual phase and merge records before using dashboard counters for product decisions.

## Gate applicability and opportunities to improve tests

| Gate or feature | What the records establish | Suggested evaluation |
| --- | --- | --- |
| Format and monotonic ratchet | The 44 deterministic evaluations passed their applicable checks. Per-step findings and duration were not retained consistently across revisions. | Record per-step elapsed time and a normalized rule identifier. Replay a deliberately misformatted fixture and a new type violation when checking wiring. |
| Ordinary tests | Zero Temporal verifier failures across 44 observed candidates. Later independent checks still surfaced regressions. | Turn recurring findings into small permanent replay cases. Compare a known bad revision with the corrected revision and count actual detections. Include memory-bounded batches, competing errors, and fallback paths in the test corpus when relevant. |
| Test guard and coverage floor | Zero explicit tamper blocks in both cohorts. Coverage was inapplicable in the notebook-only sample. A startup-era coverage error still appeared in review detail. | Keep enforcement and seed an intentional weakening in a disposable fixture. Add a notebook-only case that asserts the guard runs while reporting coverage as inapplicable. Track false positives separately. |
| Import boundaries, source coverage, diff coverage, mutation, symbolic analysis | Inapplicable for the source directory these checks target in this checkout. | Expose the reason and the target set. Evaluate the gates on package-based projects before deciding whether to change their defaults. For notebooks, consider a small executable extracted-source fixture. |
| Secret scanning and static analysis | The combined post-check had zero blocking results. Individual invocation and target coverage are unavailable from aggregate results. Static rules target source, tooling, and harness paths. The working-tree secret scan targets configured code and test directories, and the commit scan can have a wider scope. | Record installed, eligible, executed, finding count, and target class separately. Add tool-specific safe fixtures that exercise the intended target and scan mode. |
| Proof of Work and Reviewer | Both produced findings. The review approved six candidates and retained independence after Proof of Work succeeded. | Attribute findings to the first phase that produced them and label confirmed, duplicate, false positive, or out of scope. Use those labels for a shadow comparison of lower-cost Proof-of-Work schedules. |
| Rollback, merge-only checks, and recovery | The classic host gate rolled back once. The Temporal cohort shipped in single-ticket batches, so it provides little evidence about batch interaction checks. | Keep recovery paths covered with fault-injection tests. Measure checks per eligible multi-ticket merge or infrastructure failure. |

## Optional features and telemetry gaps

- Prototype was invoked once with three variant branches and one comparison report. The chosen prototype received fresh verification and independent review before merge. Two variant transcript copies failed after commits were saved. Keep branch and transcript outcomes independent in the receipt. The promotion feature introduced after the sample has no measured use here.
- Coach, tracker, and the work-tree view supported operator investigation. The run telemetry has no reliable count of CLI reads, UI visits, or whether someone opened or acted on a report. A generated report or notification activity establishes availability only.
- The archive supplies no trustworthy invocation denominators for optional utilities such as synthetic end-to-end runs, preflight or setup commands run by hand, and maintenance tools. Legacy rating, tuning, and background workflows were removed from the current command surface. Current unused-command decisions should start from the current command registry and actual feature exposure. A prior-version feature's absence from this project's records is weak evidence about its usefulness elsewhere.
- The new upfront sizing gate appeared in reconciliation results for only two retained slice attempts. Neither activated it. That is insufficient exposure to assess the gate.

## Proposed telemetry and retirement criteria

1. Emit a versioned gate event with run mode, gate name, applicability and reason, outcome, duration, and disposition. Use distinct outcomes for clean execution, finding, inapplicable, unavailable, canceled, infrastructure failure, and missing evidence. Keep candidate and base identity local so repeated runs can be recognized. Aggregate on export.
2. Record eligibility for optional and recovery paths. Example denominators include multi-ticket merges for integration checks, recovered attempts for rollback opportunities, and strategic pauses for Prototype usage. Preserve a clear stage for stops and subsequent actions.
3. Measure confirmed incremental findings and time. Carry a stable finding reference from PoW to Reviewer to Fixer, record whether a regression test was retained, and track whether it catches a deliberately regressed candidate. Capture tool installation, target selection, and outcome for each sub-gate.
4. Evaluate removals or lower frequency in shadow mode across repository shapes. Use a proposed lean plan to estimate time saved while all existing checks continue to run. Require representative notebook and package samples, plus seeded regressions and recovery failures, before changing a default. A low observed frequency can support moving an optional feature out of the default flow when its maintenance cost is measurable and its intended use remains available.
5. Keep an export format that contains aggregate counts and normalized failure categories. Branches, SHAs, file paths, exact timestamps, terminal output, and fixture values stay in the local record. Document the version and sample boundaries so another operator can reproduce the aggregate locally.
