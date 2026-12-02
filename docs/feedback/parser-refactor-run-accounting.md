# Runtime, output, and decision waits in a notebook parser refactor

This follows one supervised refactor across Classic Factory, Temporal Factory, and two Prototype comparisons. It complements the [feature-usage report](feature-usage-and-check-yield.md) with project-level time, merged code, and operator waits.

## Timeline and output

The first retained brief and first recorded Factory run date to **November 29, 2026**. The Git handoff followed the brief by about 33 minutes, and Factory started about 48 minutes after the brief. The audit ends on **December 2, 2026**, just under 70 calendar hours after the brief, after a resumed run stopped before producing its first new candidate.

| Measure | Observed result |
| --- | ---: |
| Summed Sandcastle phase and activity time | **20 h 02 min** |
| Active time with concurrent work counted once | **19 h 25 min** |
| Notebook Python source merged | **322 lines added, 91 removed** |
| Executable test source merged | **2,293 lines added** across 10 files |
| Combined notebook and executable test source | **2,615 lines added, 91 removed, net +2,524** |
| Test fixtures and fixture metadata | 24,940 lines added |
| In-scope tickets | 18 resolved, 3 remaining at cutoff |

Code counts compare the merged local branch at cutoff with its pre-refactor baseline. Notebook counts use the Python source in code cells. Tests use Git line counts. Workflow tooling, plans, docs, and archived or discarded candidates are outside the source count. The surviving logs do not establish generated lines across every attempt.

## Where the time went

| Runner | Sample | Summed time | Active time within runner |
| --- | --- | ---: | ---: |
| Classic Factory | 17 retained Planner-led traces | 6 h 23 min | 6 h 03 min |
| Temporal Factory | 5 goal and 26 slice executions, including superseded attempts | 12 h 56 min | 12 h 56 min |
| Prototype | 2 comparisons, each with 3 variants | 43 min | 26 min |

Totals use unrounded durations. Classic durations come from trace spans. Temporal durations run from activity schedule to terminal event and include queueing and retries. One reversed timestamp pair was excluded from duration calculations and retained in activity counts. Prototype durations are estimates based on recorded starts and final log writes. Calendar time also includes planning, off-hours, operator waits, and other work outside recorded phases. Interrupted launches or sessions with missing timing can make the complete run time higher.

**Review, repair, and Proof of Work accounted for about 15 h 07 min, or 78% of recorded Factory phase time.** Builders accounted for about 2 h 35 min. Temporal recorded 72 independent reviews, 11 approvals, and 50 Fixer schedules with 52 visible attempts. Its 73 Proof of Work activities yielded 60 verified results, 12 defect reports, and one unavailable result. The counts measure repeated checks as well as first attempts.

## Stops and waits

- **11 approval pauses across 7 tickets in Temporal Factory.** Nine have a recorded slice notification, and two older pauses were reconstructed from a Strategist approval result followed by an operator signal. One additional technical stop followed a failed automatic split and required an operator signal. The 12 closed waits totaled **19 h 36 min**, measured from the recorded stop to the next operator signal. Two waits accounted for **13 h 37 min**. This measures elapsed time and can include off-hours or preparing recovery work.
- **13 Classic Factory traces recorded an escalation.** Eight recorded a review escalation and five recorded a watchdog escalation followed by a split-depth refusal. Each watchdog pair counts once. Classic logs cannot establish how many of these called for a product decision.
- **A wave cap stopped otherwise eligible work.** Factory saved its merges and split plan before the run ended at its configured limit. A new execution picked up the saved tracker and then stopped because the worker's CLI rejected an invocation flag. This technical failure occurred before a new candidate existed even though a board could still show the older wave-limit notice.
- **A single malformed timing record broke the goal timeline.** An activity was recorded as finishing about 263 ms before it started. The timeline failed to render, while the workflow list and individual slice view still loaded and Factory continued merging work.
- **Both prototype comparisons led to merged candidates.** One needed recovery after session export failed following successful exploration. In the other, session export failed after variant commits had been saved. A later independent review caught a real compatibility issue in a candidate that had passed the prototype replay. The accepted patch went through the normal gates.

## Changes to evaluate

1. **Carry executable reproductions into retries.** Keep the observed production call, mocked external boundary, and expected result with the finding. Run the prior failing case first. One replay repeatedly passed when reviewers deliberately broke production call paths the test skipped. When successive reviews expose different boundaries at the ticket's size limit, split the coverage along those boundaries and carry forward the saved work.
2. **Measure continuation independently from decisions.** Record wave-budget stops, technical failures, approval pauses, dependency waits, and successful completion as distinct events. Include the saved checkpoint, next eligible work, and the next action. When a capped run has eligible work, offer checkpoint continuation or automatic continuation under an explicit overall budget. Detect incompatible CLI invocations in preflight and surface the latest failure in the dashboard.
3. **Make status resilient to telemetry defects.** Keep the work tree and progress available when the timeline cannot draw one interval. Flag the inconsistent interval locally and keep the remaining history navigable. Measure time from stop to notification, operator signal, and first resumed activity separately. Offer opt-in notification delivery through the originating chat where supported.
4. **Emit project-level accounting.** Export elapsed project time, active and summed phase time, queue time, operator wait, committed source and test changes, and terminal outcomes. Keep split parents and deferred work visible and count completed in-scope leaves separately. Reconcile results against host-confirmed merges. In this sample, classic counters showed zero drift splits even though Git contained a confirmed split, so activation counters alone would mislead a feature-removal decision.

The audit reconciles retained Classic trace spans, live and archived Temporal histories deduplicated by execution, Prototype logs, tracker entries, and Git diffs. The report omits project identifiers, exact event times, source code, fixtures, and raw logs.
