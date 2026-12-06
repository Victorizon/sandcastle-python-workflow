import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { type PhaseSpan, RunTracer } from "./diagnostics.js";
import { type MergeGateOps, mergeAndVerifyBatch } from "./merge-gate.js";
import { assessTicketSizeRisk } from "./preflight.js";
import {
  type PlannedTicket,
  type SliceRuntimeContext,
  getMaxAutoSplits,
  parseHeadAndDirty,
  parseVerdict,
  shouldStopAfterIteration,
} from "./slice-container.js";

function makeTempContext(): { ctx: SliceRuntimeContext; cleanup: () => void; readSpans: () => PhaseSpan[] } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "sandcastle-core-test-"));
  const tracer = new RunTracer(dir, false);
  return {
    ctx: { imageName: "test-img", pythonBin: "python", tracer },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
    readSpans: () =>
      readFileSync(tracer.traceFile, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as PhaseSpan),
  };
}

const TICKET_A: PlannedTicket = {
  id: "SLICE-1",
  title: "Add parser validation",
  branch: "sandcastle/slice-1",
  splitDepth: 0,
};

const TICKET_B: PlannedTicket = {
  id: "SLICE-2",
  title: "Add structured logging",
  branch: "sandcastle/slice-2",
  splitDepth: 0,
};

const APPROVE_VERDICT =
  'Reviewed diff.\n<verdict>{"approved":true,"severity":"none","summary":"Clean slice","blockingIssues":[]}</verdict>';
const REJECT_VERDICT =
  '<verdict>{"approved":false,"severity":"blocking","summary":"Missing edge case","blockingIssues":["Empty input crashes parser"]}</verdict>';

test("parseVerdict handles valid verdicts, surrounding prose, malformed JSON, and missing tags", () => {
  const ok = parseVerdict(APPROVE_VERDICT);
  assert.equal(ok?.approved, true);
  assert.equal(ok?.summary, "Clean slice");

  const rej = parseVerdict(REJECT_VERDICT);
  assert.equal(rej?.approved, false);
  assert.deepEqual(rej?.blockingIssues, ["Empty input crashes parser"]);

  assert.equal(parseVerdict("No verdict tag at all"), null);
  assert.equal(parseVerdict("<verdict>{broken json</verdict>"), null);
  assert.equal(
    parseVerdict('<verdict>{"approved":true,"severity":"invalid","summary":"x","blockingIssues":[]}</verdict>'),
    null,
  );
  const fenced = parseVerdict(
    'Summary above.\n```verdict\n{"approved":true,"severity":"minor","summary":"Fenced ok","blockingIssues":[]}\n```\n',
  );
  assert.equal(fenced?.approved, true);
  assert.equal(fenced?.summary, "Fenced ok");
});

test("mergeAndVerifyBatch rolls back atomically on Merger crash, host gate failure, and cross-slice audit reject", async () => {
  const { ctx, cleanup, readSpans } = makeTempContext();
  try {
    const rollbacks: string[] = [];
    const escalations: string[] = [];

    const baseOps: MergeGateOps = {
      getHeadSha: () => "abc1234deadbeef",
      runMerger: async () => {},
      runHostChecks: () => true,
      runMergePow: async () => null,
      runCrossSliceAudit: async () => APPROVE_VERDICT,
      rollback: (sha) => rollbacks.push(sha),
      escalate: (id) => escalations.push(id),
    };

    // 1. Merger crash -> atomic rollback + rethrow
    await assert.rejects(
      () =>
        mergeAndVerifyBatch([TICKET_A], 1, ctx, {
          ...baseOps,
          runMerger: async () => {
            throw new Error("Docker OOM killed Merger");
          },
        }),
      /Docker OOM killed Merger/u,
    );
    assert.deepEqual(rollbacks, ["abc1234deadbeef"]);

    // 2. Host check failure -> atomic rollback + escalate all slices + return false
    rollbacks.length = 0;
    escalations.length = 0;
    const hostFailRes = await mergeAndVerifyBatch([TICKET_A], 2, ctx, {
      ...baseOps,
      runHostChecks: () => false,
    });
    assert.equal(hostFailRes.ok, false);
    assert.deepEqual(rollbacks, ["abc1234deadbeef"]);
    assert.deepEqual(escalations, ["SLICE-1"]);

    // 3. Multi-branch Cross-Slice Auditor rejects -> atomic rollback, then salvages 1 clean solo slice and parks the other
    rollbacks.length = 0;
    escalations.length = 0;
    const auditFailRes = await mergeAndVerifyBatch([TICKET_A, TICKET_B], 3, ctx, {
      ...baseOps,
      runCrossSliceAudit: async () => REJECT_VERDICT,
    });
    assert.equal(auditFailRes.ok, true);
    assert.deepEqual(rollbacks, ["abc1234deadbeef"]);
    assert.deepEqual(escalations, ["SLICE-2"]);
    assert.deepEqual(auditFailRes.shippedIds, ["SLICE-1"]);

    const spans = readSpans();
    assert.ok(spans.some((s) => s.phase === "merge" && s.outcome === "rollback"));
    assert.ok(spans.some((s) => s.phase === "host_check" && s.outcome === "rollback"));
    assert.ok(spans.some((s) => s.phase === "post_merge_audit" && s.outcome === "rollback"));
  } finally {
    cleanup();
  }
});

test("assessTicketSizeRisk passes right-sized slices and flags oversized tickets upfront", () => {
  const rightSized = [
    "# Harden parser edge cases",
    "Update `src/parser.py` and `tests/test_parser.py`.",
    "## Acceptance Criteria",
    "- Empty input fails closed",
    "- Malformed JSON raises structured error",
    "- `python scripts/check.py` passes",
  ].join("\n");
  const ok = assessTicketSizeRisk(rightSized);
  assert.equal(ok.oversized, false);
  assert.equal(ok.criteriaCount, 3);
  assert.equal(ok.fileRefCount, 2);

  // Appended parent spec from `local_tracker.py view` must not inflate ticket file count
  const withParentSpec = `${rightSized}\n=== PARENT SPEC ===\n- src/other1.py\n- src/other2.py\n- src/other3.py\n`;
  assert.equal(assessTicketSizeRisk(withParentSpec).oversized, false);
  assert.equal(assessTicketSizeRisk(withParentSpec).fileRefCount, 2);

  const bloated = [
    "# Rewrite entire platform",
    "Touch `src/a.py`, `src/b.py`, `src/c.py`, `src/d.py`, `src/e.py`.",
    "## Acceptance Criteria",
    "- Criterion 1",
    "- Criterion 2",
    "- Criterion 3",
    "- Criterion 4",
    "- Criterion 5",
    "- Criterion 6",
  ].join("\n");
  const bad = assessTicketSizeRisk(bloated);
  assert.equal(bad.oversized, true);
  assert.equal(bad.reasons.length, 2);
});

test("Continuity upgrades: smart 2nd auto-split applies only to size/file explosions, never thrash or timeout", () => {
  assert.equal(getMaxAutoSplits("diff_size_explosion"), 2);
  assert.equal(getMaxAutoSplits("diff_file_explosion"), 2);
  assert.equal(getMaxAutoSplits("thrash_loop"), 1);
  assert.equal(getMaxAutoSplits("wall_clock_timeout"), 1);
  assert.equal(getMaxAutoSplits("tool_call_limit"), 1);
  assert.equal(getMaxAutoSplits("context_rot"), 1);
});

test("Continuity upgrades: 2-branch host-check clash salvages clean slice solo and parks conflicting slice", async () => {
  const { ctx, cleanup } = makeTempContext();
  try {
    const rollbacks: string[] = [];
    const escalations: string[] = [];
    let mergedBranches: string[] = [];
    let headCounter = 0;

    const ops: MergeGateOps = {
      getHeadSha: () => `sha-${headCounter}`,
      runMerger: async (tickets) => {
        mergedBranches = tickets.map((t) => t.id);
        headCounter += 1;
      },
      runHostChecks: () => {
        // Combined batch fails; SLICE-1 solo passes; SLICE-2 solo fails
        return mergedBranches.length === 1 && mergedBranches[0] === "SLICE-1";
      },
      runMergePow: async () => null,
      runCrossSliceAudit: async () => APPROVE_VERDICT,
      rollback: (sha) => rollbacks.push(sha),
      escalate: (id) => escalations.push(id),
    };

    const res = await mergeAndVerifyBatch([TICKET_A, TICKET_B], 1, ctx, ops);
    assert.equal(res.ok, true);
    assert.deepEqual(escalations, ["SLICE-2"]);
    assert.deepEqual(res.shippedIds, ["SLICE-1"]);
    assert.equal(rollbacks.length, 2); // 1 batch rollback + 1 solo rollback for SLICE-2
  } finally {
    cleanup();
  }
});

test("F6+F7: mergeAndVerifyBatch runs PoW and audit in parallel, adjudicates PoW defects conditionally, and records verifiedHeadSha", async () => {
  const { ctx, cleanup } = makeTempContext();
  try {
    // 1. Verified PoW + approved initial audit -> concurrent execution, 1 audit call, verifiedHeadSha returned
    let inFlight = 0;
    let maxInFlight = 0;
    let auditCalls = 0;
    const passRes = await mergeAndVerifyBatch([TICKET_A, TICKET_B], 1, ctx, {
      getHeadSha: () => "sha-verified-123",
      runMerger: async () => {},
      runHostChecks: () => true,
      runMergePow: async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 30));
        inFlight -= 1;
        return { status: "verified", scenarios: ["A+B"], failingEvidence: [], summary: "Combined OK" };
      },
      runCrossSliceAudit: async () => {
        auditCalls += 1;
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 30));
        inFlight -= 1;
        return APPROVE_VERDICT;
      },
      rollback: () => {},
      escalate: () => {},
    });
    assert.equal(maxInFlight, 2);
    assert.equal(auditCalls, 1);
    assert.equal(passRes.ok, true);
    assert.equal(passRes.verifiedHeadSha, "sha-verified-123");

    // 2. PoW finds defect while initial audit approved -> follow-up audit receives PoW evidence and can block batch
    const auditPowInputs: string[] = [];
    const defectRes = await mergeAndVerifyBatch([TICKET_A, TICKET_B], 2, ctx, {
      getHeadSha: () => "sha-pre",
      runMerger: async () => {},
      runHostChecks: () => false, // causes solo fallback after batch audit rejects to fail too -> ok: false
      runMergePow: async () => ({
        status: "defect_found",
        scenarios: ["A+B interaction"],
        failingEvidence: ["Combined discount overflows cap"],
        summary: "Cross-slice defect found",
      }),
      runCrossSliceAudit: async (_pre, _tickets, powEvidence) => {
        auditPowInputs.push(powEvidence);
        return auditPowInputs.length === 1 ? APPROVE_VERDICT : REJECT_VERDICT;
      },
      rollback: () => {},
      escalate: () => {},
    });
    assert.equal(defectRes.ok, false);
    assert.equal(defectRes.verifiedHeadSha, undefined);

    // Same PoW defect scenario with passing hostChecks on solo fallback -> triggers 2nd adjudication audit
    auditPowInputs.length = 0;
    const adjRes = await mergeAndVerifyBatch([TICKET_A, TICKET_B], 3, ctx, {
      getHeadSha: () => "sha-salvaged-1",
      runMerger: async () => {},
      runHostChecks: () => true,
      runMergePow: async () => ({
        status: "defect_found",
        scenarios: ["A+B interaction"],
        failingEvidence: ["Combined discount overflows cap"],
        summary: "Cross-slice defect found",
      }),
      runCrossSliceAudit: async (_pre, _tickets, powEvidence) => {
        auditPowInputs.push(powEvidence);
        return auditPowInputs.length === 1 ? APPROVE_VERDICT : REJECT_VERDICT;
      },
      rollback: () => {},
      escalate: () => {},
    });
    assert.equal(auditPowInputs.length, 2);
    assert.match(auditPowInputs[1] ?? "", /Status: defect_found/u);
    assert.match(auditPowInputs[1] ?? "", /Combined discount overflows cap/u);
    assert.equal(adjRes.ok, true);
    assert.deepEqual(adjRes.shippedIds, ["SLICE-1"]);
    assert.equal(adjRes.verifiedHeadSha, "sha-salvaged-1");

    // 3. Initial audit already rejected + PoW defect_found -> no redundant 2nd audit call
    let preRejectedCalls = 0;
    await mergeAndVerifyBatch([TICKET_A, TICKET_B], 4, ctx, {
      getHeadSha: () => "sha-0",
      runMerger: async () => {},
      runHostChecks: () => true,
      runMergePow: async () => ({
        status: "defect_found",
        scenarios: ["A+B"],
        failingEvidence: ["Clash"],
        summary: "Defect",
      }),
      runCrossSliceAudit: async () => {
        preRejectedCalls += 1;
        return REJECT_VERDICT;
      },
      rollback: () => {},
      escalate: () => {},
    });
    assert.equal(preRejectedCalls, 1);
  } finally {
    cleanup();
  }
});

test("F6 regression: mergeAndVerifyBatch rolls back to preMergeSha when runCrossSliceAudit or follow-up audit throws", async () => {
  const { ctx, cleanup, readSpans } = makeTempContext();
  try {
    // (a) Initial parallel runCrossSliceAudit throws after runMerger + runHostChecks succeeded -> rollback + rethrow
    let currentHead = "sha-pre-initial-throw";
    const rollbacks: string[] = [];
    await assert.rejects(
      () =>
        mergeAndVerifyBatch([TICKET_A, TICKET_B], 10, ctx, {
          getHeadSha: () => currentHead,
          runMerger: async () => {
            currentHead = "sha-merged-unverified";
          },
          runHostChecks: () => true,
          runMergePow: async () => null,
          runCrossSliceAudit: async () => {
            throw new Error("transient worktree/docker failure");
          },
          rollback: (sha) => {
            rollbacks.push(sha);
            currentHead = sha;
          },
          escalate: () => {
            assert.fail("escalate should not be called when post-merge audit crashes and rethrows");
          },
        }),
      /transient worktree\/docker failure/u,
    );
    assert.deepEqual(rollbacks, ["sha-pre-initial-throw"]);
    assert.equal(currentHead, "sha-pre-initial-throw");

    // (b) Follow-up runCrossSliceAudit (triggered by PoW defect_found) throws -> rollback + rethrow
    currentHead = "sha-pre-followup-throw";
    rollbacks.length = 0;
    let auditAttempt = 0;
    await assert.rejects(
      () =>
        mergeAndVerifyBatch([TICKET_A, TICKET_B], 11, ctx, {
          getHeadSha: () => currentHead,
          runMerger: async () => {
            currentHead = "sha-merged-followup";
          },
          runHostChecks: () => true,
          runMergePow: async () => ({
            status: "defect_found",
            scenarios: ["A+B interaction"],
            failingEvidence: ["Combined state mismatch"],
            summary: "Cross-slice defect found",
          }),
          runCrossSliceAudit: async () => {
            auditAttempt += 1;
            if (auditAttempt === 1) return APPROVE_VERDICT;
            throw new Error("follow-up audit container crashed");
          },
          rollback: (sha) => {
            rollbacks.push(sha);
            currentHead = sha;
          },
          escalate: () => {
            assert.fail("escalate should not be called when follow-up audit crashes and rethrows");
          },
        }),
      /follow-up audit container crashed/u,
    );
    assert.equal(auditAttempt, 2);
    assert.deepEqual(rollbacks, ["sha-pre-followup-throw"]);
    assert.equal(currentHead, "sha-pre-followup-throw");

    // (c) runMergePow throws inside Promise.all -> rollback + rethrow
    currentHead = "sha-pre-pow-throw";
    rollbacks.length = 0;
    await assert.rejects(
      () =>
        mergeAndVerifyBatch([TICKET_A, TICKET_B], 12, ctx, {
          getHeadSha: () => currentHead,
          runMerger: async () => {
            currentHead = "sha-merged-pow";
          },
          runHostChecks: () => true,
          runMergePow: async () => {
            throw new Error("merge PoW runner crashed");
          },
          runCrossSliceAudit: async () => APPROVE_VERDICT,
          rollback: (sha) => {
            rollbacks.push(sha);
            currentHead = sha;
          },
          escalate: () => {},
        }),
      /merge PoW runner crashed/u,
    );
    assert.deepEqual(rollbacks, ["sha-pre-pow-throw"]);
    assert.equal(currentHead, "sha-pre-pow-throw");

    const spans = readSpans();
    assert.ok(
      spans.some(
        (s) =>
          s.cycle === 10 &&
          s.phase === "post_merge_audit" &&
          s.outcome === "rollback" &&
          (s.detail ?? "").includes("sha-pre"),
      ),
    );
    assert.ok(spans.some((s) => s.cycle === 11 && s.phase === "post_merge_audit" && s.outcome === "rollback"));
    assert.ok(spans.some((s) => s.cycle === 12 && s.phase === "post_merge_audit" && s.outcome === "rollback"));
  } finally {
    cleanup();
  }
});

test("parseHeadAndDirty & shouldStopAfterIteration cover completion signal, clean commit, dirty tree, unchanged HEAD, and drift", () => {
  assert.deepEqual(parseHeadAndDirty("abc1234\n__DIRTY__\n"), { head: "abc1234", dirty: "" });
  assert.deepEqual(parseHeadAndDirty("abc1234\n__DIRTY__\n M src/foo.py\n"), {
    head: "abc1234",
    dirty: "M src/foo.py",
  });

  // 1. completionSignal present -> stop
  assert.equal(
    shouldStopAfterIteration({
      completionSignal: "COMPLETE",
      startHead: "sha1",
      postHead: "sha1",
      dirtyStatus: "M src/foo.py",
      hasDrift: false,
    }),
    true,
  );
  // 2. Clean new commit (postHead !== startHead && dirtyStatus === "") -> stop
  assert.equal(
    shouldStopAfterIteration({
      startHead: "sha1",
      postHead: "sha2",
      dirtyStatus: "",
      hasDrift: false,
    }),
    true,
  );
  // 3. New commit but uncommitted edits remain -> continue
  assert.equal(
    shouldStopAfterIteration({
      startHead: "sha1",
      postHead: "sha2",
      dirtyStatus: "M src/foo.py",
      hasDrift: false,
    }),
    false,
  );
  // 4. HEAD unchanged -> continue (critical for fix phase)
  assert.equal(
    shouldStopAfterIteration({
      startHead: "sha1",
      postHead: "sha1",
      dirtyStatus: "",
      hasDrift: false,
    }),
    false,
  );
  // 5. Drift detected -> stop
  assert.equal(
    shouldStopAfterIteration({
      startHead: "sha1",
      postHead: "sha1",
      dirtyStatus: "M src/foo.py",
      hasDrift: true,
    }),
    true,
  );
});
