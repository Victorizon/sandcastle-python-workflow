# Factory continuity and stop notifications

## Observed run

This is one supervised Factory run for a multi-slice refactor with a replay baseline. The estimates come from the phase trace and final dashboard state. Work ran in parallel, so the phase totals include overlapping work.

| Metric | Result |
| --- | --- |
| Wall time to terminal state | About 49 minutes |
| Cycles used | 3 of 6 |
| Slices started and outcome | 5 started, 4 merged, 1 saved with review limit reached |
| Merge verification | 2 merge batches passed host checks |
| Completed reviewer rounds | 13, including 3 progress-granted third rounds |
| Remediation | 8 completed Fixer passes |
| Recorded phase time | About 27 reviewer-minutes and 22 Fixer-minutes |
| Docker session-export errors during review | 2 on one slice. Both retried and reached a verdict without consuming a review round. The slice merged. |
| Recorded test-tamper blocks or watchdog splits | 0 |
| Proof-of-work checks unavailable | 6, including 1 cross-slice check |

The adaptive review cap and infrastructure retry from #43 were exercised in this run. Two slices merged after their third review. The remaining slice stopped after its third completed review with two unresolved parity findings and a saved commit. The run still had cycle capacity. The outstanding prerequisite meant no downstream slice could proceed.

The six proof-of-work attempts failed at invocation. The agent runner requires a single iteration when structured output is enabled. The ordinary reviewer and merge checks continued.

## Proposed next changes

### Resume from the last verified phase

Persist a checkpoint for each slice with the commit, base, last completed phase, and unresolved findings. A resumed run can confirm that the commit and relevant verification inputs still match, then continue at the first incomplete phase. If the base or verification inputs changed, rerun the affected checks. Keep approvals tied to the commit they reviewed.

Separate the next action by stop reason. A session-export failure can retry the affected phase from the saved commit. A review-limit stop can present the remaining findings and offer a handoff for a focused fix. A dependency wait should name the blocking slice. Carry progress across the run boundary so restarting does not require rediscovering which work and checks were already saved.

### Make the stop visible

Persist one terminal event per run with the outcome, stopped phase, reason, merge count, checkpoint, and report link. Show it as a persistent banner on the dashboard and replay it when the dashboard reconnects. Keep the saved report accessible after the live server shuts down. If the process exits before writing an event, reconcile the last saved state against process liveness and mark the run interrupted.

For an open dashboard, an opt-in browser notification can link to that banner. For runs launched from a chat client, an opt-in status integration could deliver the same event to the originating conversation through an authorized client capability. The local runner can expose the event independently of chat delivery. Send only the status summary and a usable report link.

One example notification

> Factory stopped in cycle 3. Four slices merged. One slice reached the review limit with two open findings. Its commit is saved. Open the report for the handoff.

### Validate proof-of-work before dispatch

Check the installed runner's structured-output options at startup and verify that a proof-of-work call can reach a verdict. Treat an invocation or capability error as **Check unavailable** in the trace, dashboard, and handoff. This lets reviewers distinguish missing evidence from a completed check that found a problem.

## Acceptance checks

- Interrupt a reviewer after the worker commit, then restart. The saved branch and findings survive, and the runner resumes at the first incomplete phase.
- Change the base commit after a checkpoint. The runner reruns affected gates before trusting prior evidence or merging.
- Stop on a review limit, an infrastructure error, and a merge completion. Each produces one terminal event, visible after dashboard reconnect and available to an authorized status integration.
- Supply incompatible proof-of-work options. Preflight identifies the configuration problem and reports the check as unavailable.

## Follow-up run stopped at the watchdog limit

A retry resumed work on the remaining prerequisite. Automated checks and four proof-of-work probes passed on the first candidate. Review found that the candidate changed behavior on an edge case. The first fix reduced the diff to 199 lines, and the next review still found open scope and efficiency issues. The following fix grew the diff to 412 lines against a 400-line watchdog limit. The slice was already at maximum split depth, so Factory stopped with `watchdog_limit_reached` and saved the latest attempt on its branch. The four prior merges were preserved, and three downstream slices remained blocked. The ticket appeared as **Needs human**, though the remaining work was a technical recovery step.

Keep the latest attempt and link it to the last completed review, its exact commit, and the open findings. When the watchdog stops an oversized fix, use those findings to propose smaller follow-up slices within a bounded recovery budget. Keep the diff and split limits active. Reuse check results only where the relevant inputs still match, and rerun affected checks before merging.

When automatic recovery runs out, persist and optionally notify the operator of the specific stop reason. Show the saved checkpoint, the blocked dependencies, and the next action in the dashboard. In this case the next action was to split the remaining work and resume from the reviewed candidate.

The [adaptive recovery follow-up](factory-adaptive-recovery.md) adds observations across retries, a checkpoint policy, and acceptance scenarios.
