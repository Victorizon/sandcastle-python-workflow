# Factory continuity and adaptive recovery

A supervised Factory run can preserve a branch and still leave the operator to reconstruct what passed, which finding remains, and how to restart. This report extends #44, #47, and #51 with aggregate observations and a proposed recovery policy. It reflects runs using several harness versions through #50.

## Observations

The sample covers 15 saved Factory traces from one behavior-preserving refactor. It includes retries and interrupted runs. Counts describe this sample, and phase events from parallel workers can overlap. Several early traces also appear in the earlier reports.

| Observation | Count |
| --- | ---: |
| Saved Factory traces | 15 |
| Traces containing a review escalation | 7 |
| Fixer stops at the 45-tool-call watchdog | 4 |
| Fixer stops at the old 400-line diff watchdog | 1 |
| Watchdog stops accompanied by an exhausted auto-split depth | 5 |
| Merge batches that passed host verification | 8 |
| Provisional merge batches rolled back by host verification | 1 |
| Completed Fixer passes recorded in the traces | 29 |

These events have different implications. Some runs merged useful work before a later slice stopped. Review escalations occurred with cycles still available. The open prerequisite blocked the next eligible work, so a higher outer cycle limit would have had little effect on those runs.

### What the operator had to do

- **Recover a tool-budget stop.** The Fixer saved a commit before reaching its call limit. Factory retained the branch, and its split-depth allowance for this stop reason was exhausted. The operator preserved the latest commit separately, read the unresolved findings, and split the ticket into ordered pieces. The first slice pinned observable legacy behavior. Two slices migrated separate callers. A final slice reused decoded state where the old readers agreed. Dependent work remained blocked until the replacement slices completed.
- **Distinguish diff sizing from a correctness finding.** One reviewed candidate matched the frozen replay. Its sole remaining review finding was a 214-line diff against the ticket's under-200 target. The operator approved an exception for that ticket and candidate. Factory verified and merged the exact same change. In another retry, automated probes passed on a 199-line diff while a reviewer still reproduced a missing diagnostic count. Those two stops called for different responses.
- **Recover a worker and host mismatch.** A test-only slice passed Docker review. The host gate rolled back the provisional merge because two tests assumed the same JSON nesting cutoff in both environments. With the interpreter recursion setting at 1,000, the standard decoder rejected a 1,000-level input on Docker Python 3.11.2 and accepted it on the WSL host's Python 3.12.3. The successful retry retained real deep-input coverage and exercised decoder failure deterministically. Review and host verification passed, and the next slice started.
- **Recover an infrastructure failure.** A Builder session-export failure recovered on the automatic retry. A separate proof-of-work export failure made the verdict unavailable, and ordinary verification continued. A worker commit can be durable even when exporting its session fails. Each is worth tracking independently.
- **Recover a host restart.** The checkout retained confirmed merges and a saved candidate. A preserved worktree also contained two uncommitted edits. The operator saved those edits on a local backup branch before replanning. The test image survived, while a launcher compatibility file in temporary storage needed to be recreated.

## Proposed recovery policy

### Persist the handoff across runs

Record a checkpoint after each durable phase transition in a store that survives a host restart. Keep the latest attempted candidate and the latest verified candidate, along with the base commit, ticket revision, phase outcomes, open findings, and remaining recovery budget. Identify evidence by the exact commit and relevant gate inputs, such as the test or prompt revision, runner version, and runtime image. Record the host verification environment separately. Persist findings as short behavior descriptions with a way to reproduce them. Leave raw terminal output behind the same local permissions as the worktree.

On restart, acquire the project lock, reconcile any provisional merge with the actual Git and tracker state, and find the first incomplete phase. Reuse a gate result only when its inputs still match. A changed candidate invalidates prior approvals, and a changed base or runtime can invalidate affected verification. If a worker session is unavailable, pick up from the Git checkpoint with the relevant findings. If a worktree contains uncommitted changes, preserve them and record their verification status before recovering. Give phase attempts and merge transactions stable identifiers so replay after interruption is idempotent.

### Route recovery by the reason for the stop

| Stop reason | Default action |
| --- | --- |
| Transient session or container failure | Retry the affected phase once on the same candidate. Record attempts separately from verdicts. Mark proof of work unavailable if export or invocation keeps failing. |
| Review limit with a narrower, reproduced finding | Carry the repro and expected behavior into one bounded recovery attempt. Give findings stable IDs so rewording or rediscovery consumes the same budget. Verify the new commit and keep outstanding findings visible. |
| Repeated finding or tool-budget exhaustion without measurable progress | Save the attempted change and use the remaining findings to propose a smaller split. If the last phase already produced verified evidence for the candidate, resume at the next applicable phase. |
| Diff size alone | Surface the actual file count, raw lines, and weighted lines with the exceeded policy. If the repository permits an exception, record an explicit approval for that slice revision and candidate. Otherwise propose a genuine split that preserves the acceptance criteria. |
| Host-only verification failure | Roll back the provisional merge. Preserve the candidate, record the failing gate and both runtime signatures, and hand off a focused repro. When runtimes differ, use an isolated host checkout to catch runtime-sensitive test failures earlier. |
| Cycle or wall-clock budget exhausted | Persist a resumable pause with the next eligible phase. The next authorized run starts there with the saved per-slice recovery history. |

Keep the existing verification, review, test protection, and rollback gates. Apply any additional recovery budget to the original ticket lineage across runs and splits. Use progress signals such as a newly passing reproduction or fewer independently reproduced blockers. Repeated failures, a growing scope, or missing evidence should trigger replanning or a specific handoff. When automatically splitting, preserve the attempted branch, map each remaining acceptance criterion to a child, preserve downstream dependencies, validate the graph, and persist the plan before dispatching it.

### Report goal progress separately from run activity

After a host-confirmed merge, recompute eligible work and continue if the current budget allows. Use the full tracker state to distinguish a complete goal, pending work with no eligible ticket, a planned pause at a budget, an interrupted process, and a technical stop that requires an operator. An empty Planner response is one scheduling result. Confirm goal completion from resolved work and any required final gate.

On the project view, show deliverable tickets in dependency order, completed tickets, the currently active ticket, and which ticket it unlocks. Show split parents as expandable groups. Place Builder, Reviewer, Fixer, and proof-of-work attempts under their ticket as phase history. A finish or stop event should show the specific outcome, a usable saved report link, and the next action. Reconnects should replay the latest outcome from durable state.

## Acceptance scenarios

| Scenario | Expected behavior |
| --- | --- |
| Interrupt after a worker commit and before review | The next run finds the candidate and starts at the first incomplete phase. Any detached or uncommitted work is preserved and reported accurately. |
| Change the base, candidate, or a gate input | The run invalidates the affected evidence and requires the applicable checks before merging. |
| Hit the tool cap after saving a verified candidate | The checkpoint survives and the run resumes at the next valid phase, or gives a specific reason why it cannot. |
| Hit a review limit with an unchanged repro across two launches | Recovery history survives both launches. The same finding cannot reset the retry budget by being rephrased. |
| Replace a blocked ticket with ordered children | Every unfinished acceptance criterion has an owner. Dependents remain blocked until the required children are complete. |
| Pass in Docker and fail on the host | The merge is rolled back and the status remains provisional until the exact candidate passes required checks. The retry gets a reproducible failure and both runtime signatures. |
| Lose the proof-of-work session export | One bounded retry uses the same candidate. If it fails, the record distinguishes missing evidence from a defect verdict. |
| Finish a slice with remaining eligible work, hit a run budget, or exhaust the eligible queue | The dashboard respectively shows the next slice, a resumable pause, or the blocking dependency. The goal completes only when every required deliverable and the final gate are complete. |

Useful measures for a rollout include operator interventions per ten merged slices, the share of restarts that resume at the correct phase, redundant worker phases after restart, and how often each stop reason recurs. Track time from first stop to verified merge separately from the original implementation time.

The [Temporal follow-up](temporal-pause-visibility-and-recovery-metrics.md) covers paused-slice visibility and the measured repair and Strategist workload.
