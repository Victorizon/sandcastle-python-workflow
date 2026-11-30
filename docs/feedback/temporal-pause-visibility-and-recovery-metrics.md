# Temporal pause visibility and recovery metrics

This report follows #51, #52, and the Temporal rollout in #53 and #54. It describes an observed pause and aggregate recovery data from one supervised refactor. The observations predate #55. That update adds a Tactical-versus-Strategic router, narrative briefs, and operator notifications. The scenarios below can help verify the new routing and close the remaining work-tree visibility gap.

## A paused slice appears to be working

An operator opened the Temporal timeline for a slice after its final review. Both the goal and the slice showed **Running**. The slice had used its automatic recovery budget. It was waiting for approval of a targeted Fixer pass, and the server reported zero pending activities.

| Source | Observed state |
| --- | --- |
| Temporal slice execution | `RUNNING` |
| Sandcastle slice query | `paused_for_human`, recovery budget `0` |
| Temporal execution details | Zero pending activities |
| Sandcastle goal query | `running`, one entry in `activeSliceIds`, empty `awaitingHumanIds` |

The Temporal execution status is consistent with a workflow waiting on a signal. The gap is in the project view. The goal snapshots the active slice IDs when it dispatches a wave. While it waits for the child to finish, the goal query can still present the child as active and omit it from `awaitingHumanIds`. The operator has to open a separate slice query to discover why nothing is happening.

### Proposed work-tree behavior

- Keep Temporal execution status available and show the Sandcastle phase beside it. A slice waiting for a decision should show **Waiting for approval** in the work tree, with the proposed action, the saved candidate, remaining budget, and the time it entered that state.
- Update the parent projection when a child enters or leaves a pause. If another slice is still working, show both states. If every current slice is waiting, show **Waiting for approval** at the goal level and link to the children. Keep the tracker count and time of the last actual activity visible.
- Persist phase transitions in workflow state. Child-to-parent signals are one option. Use the child execution identity and a transition sequence so duplicate or late events cannot clear a newer pause. Expose coarse phase and approval state in the work-tree UI or as queryable Temporal metadata. Keep detailed findings in the authorized local workflow query or brief.
- Tie the approval action to the exact slice execution and candidate. A stale or duplicate action should leave a clear status. On reconnect, show the active approval request and whether a worker is connected to process it. Update the progress summary when a Strategist recommendation actually starts a Fixer.

The notifications in #55 can use the same durable phase and decision state as the work tree. A notification identifies the stop when it happens. The projected phase explains it when the operator returns later.

## How often recovery agents ran

The sample includes retries and two manually superseded slice executions. The classic and Temporal samples cover different parts of the same project. The Temporal sample concentrates on difficult slices that had already blocked progress. These are descriptive counts, with no controlled comparison of the runners.

| Measure | Classic Factory | Temporal Factory |
| --- | ---: | ---: |
| Source records | 16 traces containing a Planner span | 2 goal executions and 4 slice executions |
| Repair phases recorded or scheduled | 36 Fixer spans | 11 Fixer activity schedules |
| Repair attempt count | Internal retries are outside the phase totals | 12 activity attempts, including one retry |
| Repair outcomes | 31 phase passes, 5 escalations | 9 activities returned a clean result, 1 returned a watchdog stop with a saved commit, 1 timed out |
| Recovery Strategist calls | Feature unavailable | 7 scheduled, 7 completed |
| Repair time | About 134 summed phase-minutes, median 2.8 minutes | About 71 summed scheduled-to-terminal activity-minutes, median 5.4 minutes |

The classic figures count trace spans. The Temporal attempt total uses the attempt number in terminal activity history. Temporal durations include retry and queue time. Sums can include overlapping periods and measure logged phase time. A phase pass or a completed activity means that phase returned successfully. A host-confirmed merge is a separate result.

Of the 11 Temporal Fixer schedules, **7 came from ordinary review feedback and 4 from Strategist recommendations**. The seven Strategist calls took about **2½ minutes combined**. Their proposals broke down as follows:

| Proposal | Count | What followed in this sample |
| --- | ---: | --- |
| Autonomous retry with a reproduction | 4 | A Fixer was scheduled on the existing branch |
| Autonomous split | 1 | The split activity ran and returned without creating children because the split-depth limit had been reached |
| Retry requiring approval | 1 | The slice remained open waiting for a signal at the sample cutoff |
| Split requiring approval | 1 | An operator applied the split in the tracker and reconnected the goal |

The 11 Temporal Fixer schedules were accompanied by **14 mechanical verification activities, 14 proof-of-work activities, and 14 independent reviews** across the sampled slices. Summed elapsed time was about 71 minutes for Fixer, 41 for review, 29 for proof of work, and nine for mechanical verification. The Strategist's own runtime was small beside the work its proposals dispatched. At the sample cutoff, the sampled Temporal slices had produced saved candidates and revised plans. They had yet to produce a host-confirmed merge.

## Workflow changes to evaluate

1. **Give the router the facts it needs to pick an action that can run.** Pass the branch checkpoint, the remaining lineage budget, and split depth for the current stop reason into recovery. If the split policy already rules out an automatic split, surface the available operator actions in the brief without scheduling a doomed activity. Preserve the saved candidate and the dependency graph through an approved split.
2. **Carry the same reproduction across repair rounds.** Attach a short, executable case and expected result to each finding where possible. A tactical Fixer should know exactly which reproduction is open, why the preceding fix fell short, and which other behavior to preserve. Re-evaluate whether the work needs a different design when the same invariant keeps failing, even if each reviewer describes a different example.
3. **Measure what the next pass buys.** Record the source of each repair, scheduled activities, actual attempts, operator wait, a stable finding ID, and the host-confirmed result. Report time from the first block to a verified merge, plus how often retries reopen the same finding. Split measurements by tactical and strategic routing so #55 can be evaluated against a useful baseline.
4. **Reduce repeated investigation where evidence can be reused.** Keep the reproducible check with the slice and run it first on each new candidate. Keep required verification and independent review tied to the exact candidate. Consider reusing prior proof-of-work scenarios when their inputs still match, and generate fresh ones where the changed behavior warrants it. Measure duplicate probe generation and regressions before changing the default policy.
5. **Keep pauses visible and actionable.** Record a decision-required event with the active child, the action available, and the local report link. Make the goal list reflect the same state, including after a reconnect. A displayed pause should let the operator tell whether any agent is currently working.

## Acceptance scenarios

- Hold a slice at a decision signal with no pending Activity. The native Temporal status remains `RUNNING`, the work-tree phase reads **Waiting for approval**, and the goal lists it in `awaitingHumanIds`.
- Run one active child alongside a paused child. The goal shows the correct child in each state. Approving the paused child records one transition back to the running phase.
- Reconnect with a slice waiting and with a newer attempt already running. Restore the current state and ignore stale transition or approval events.
- A Strategist proposes a split beyond the configured automatic limit. The brief explains the constraint and shows the operator action. No ineffective split activity is dispatched.
- An activity times out and retries on the same checkpoint. The report shows one scheduled phase, two attempts, and the terminal outcome. Distinguish watchdog stops, unavailable evidence, and host-confirmed merges.
