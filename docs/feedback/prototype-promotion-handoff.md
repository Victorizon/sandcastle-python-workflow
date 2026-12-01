# Hand a selected prototype back to a supervised workflow

A supervised slice reached its review limit. A separate Prototype run compared three designs on isolated Git branches and produced a report. A selected branch offered a useful alternative for the paused slice. The operator wanted it to go through the ordinary verification and merge path.

Prototype currently provides the source branches, comparison report, and a human pick. The operator still has to move the selected commit onto the correct slice branch and coordinate the retry. In this example, the operator preserved the paused candidate and the original prototype, recreated the slice branch on the current integration branch, cherry-picked the selected commit, then closed the superseded execution. The same tracker ticket was picked up by a fresh child in the existing Temporal goal. That child entered the standard Verifier with a new candidate SHA and no verified SHA. The Verifier passed and the child proceeded to Proof of Work. This confirms that the current pieces can support the handoff. The handoff itself was assembled manually.

## Proposed workflow

```text
Prototype run in its own workspace
  → Saved variant branch, exact commit and comparison report
  → Operator selects a variant and target slice
  → Sandcastle saves the previous slice candidate and stages the selected diff
  → The target slice starts a fresh attempt in the existing goal
  → Verifier → Proof of Work → Independent Reviewer → Merge Gate
```

Keep the prototype workspace and original branch available throughout. Present the source branch and SHA, the target ticket and current candidate, the integration branch head, and the expected diff before applying a handoff. Support selection from a separate local checkout of the same repository. The resulting ticket commit should record the source SHA and report reference. A conflict or mismatch should keep both refs available and report the exact step that needs attention.

Use the existing goal and tracker identity. A waiting execution can be superseded after the replacement branch is ready, with both attempts visible in the work tree. Completed tickets, downstream dependencies, and the integration branch stay in place while the new attempt runs. Reset candidate-specific review and verification evidence. A previously passing prototype test can supply a reproduction for the new attempt. The standard Verifier, Proof of Work, independent review and merge checks run against the exact new candidate and its current base.

Show a handoff receipt with source, target, queued phase, and any unresolved findings. If the candidate fails, keep the prototype and the failed attempt available so the operator can retry normally or make a separate explicit decision under the existing review policy.

## Acceptance scenarios

- Select a committed variant for a slice that is waiting for a decision. Confirm the goal resumes the same tracker ticket and treats the selected code as an unverified candidate. Confirm all ordinary gates run before a successful merge.
- Fail Proof of Work or independent review on the staged candidate. Verify that the integration branch and completed tickets retain their previous state, the source variant remains inspectable, and the new failure has a link in the work tree.
- Change the target candidate or integration base after preparing the handoff. Reject the stale selection or require a new preview against the new base. Keep both original refs available if applying the diff conflicts.
- Repeat the same selection after reconnecting to the goal. Reuse the handoff receipt and candidate. Avoid creating a duplicate child, applying the change twice, or releasing dependent work before a successful merge.
