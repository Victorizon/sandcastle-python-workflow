import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { PMDashboard } from "./dashboard.js";
import { type PhaseSpan, RunTracer } from "./diagnostics.js";
import { type MergeGateOps, mergeAndVerifyBatch } from "./merge-gate.js";
import { assessTicketSizeRisk } from "./preflight.js";
import {
  type PlannedTicket,
  type SliceRuntimeContext,
  getMaxAutoSplits,
  parseVerdict,
} from "./slice-container.js";
import { type SliceRunnerOps, hasReviewProgress, processTicket } from "./slice-runner.js";

function makeTempContext(): { ctx: SliceRuntimeContext; cleanup: () => void; readSpans: () => PhaseSpan[] } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "sandcastle-core-test-"));
  const tracer = new RunTracer(dir, false);
  const dashboard = new PMDashboard({ mode: "factory", dockerImage: "test-img", maxCycles: 2 });
  return {
    ctx: { imageName: "test-img", pythonBin: "python", dashboard, tracer },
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
});

test("processTicket approves happy path and records review trace span + quality metrics", async () => {
  const { ctx, cleanup, readSpans } = makeTempContext();
  try {
    const ops: SliceRunnerOps = {
      runWatched: async () => ({ ok: true, decomposed: false }),
      runVerify: async () => ({
        guardExit: 0,
        guardOut: "",
        checkExit: 0,
        checkOut: "Coverage floor PASS: 100.00% >= 100.00%.\nMutation score: 19/19 killed (100.0%).",
      }),
      runPow: async () => null,
      runReview: async () => ({
        reviewStdout: APPROVE_VERDICT,
        postCheckExit: 0,
        postCheckOut: "Coverage floor PASS: 100.00% >= 100.00%.\nMutation score: 19/19 killed (100.0%).",
      }),
      isAhead: () => true,
      escalate: () => {
        throw new Error("Should not escalate on happy path");
      },
    };

    const res = await processTicket(TICKET_A, 1, ctx, ops);
    assert.deepEqual(res, { approved: true, decomposed: false });
    assert.equal(ctx.dashboard.getState().slices[0]?.stage, "merging");
    const spans = readSpans();
    assert.ok(spans.some((s) => s.phase === "review" && s.outcome === "pass" && s.sliceId === "SLICE-1"));
  } finally {
    cleanup();
  }
});

test("processTicket recovers from tamper strike 1 via Fixer, and escalates on strike 2", async () => {
  const { ctx, cleanup } = makeTempContext();
  try {
    let verifyCalls = 0;
    let fixCalls = 0;
    const escalated: string[] = [];

    // Strike 1 -> Fixer -> Pass
    const recoverOps: SliceRunnerOps = {
      runWatched: async (p) => {
        if (p.phase === "fix") fixCalls += 1;
        return { ok: true, decomposed: false };
      },
      runVerify: async () => {
        verifyCalls += 1;
        return verifyCalls === 1
          ? { guardExit: 1, guardOut: "Modified locked test_guard.py", checkExit: 1, checkOut: "" }
          : { guardExit: 0, guardOut: "", checkExit: 0, checkOut: "" };
      },
      runPow: async () => null,
      runReview: async () => ({ reviewStdout: APPROVE_VERDICT, postCheckExit: 0, postCheckOut: "" }),
      isAhead: () => true,
      escalate: (id) => escalated.push(id),
    };
    const res1 = await processTicket(TICKET_A, 1, ctx, recoverOps);
    assert.equal(res1.approved, true);
    assert.equal(fixCalls, 1);
    assert.equal(escalated.length, 0);

    // Strike 1 -> Fixer -> Strike 2 -> Escalate immediately
    const strike2Ops: SliceRunnerOps = {
      ...recoverOps,
      runVerify: async () => ({
        guardExit: 1,
        guardOut: "Repeated tampering attempt",
        checkExit: 1,
        checkOut: "",
      }),
    };
    const res2 = await processTicket(TICKET_B, 1, ctx, strike2Ops);
    assert.deepEqual(res2, { approved: false, decomposed: false });
    assert.deepEqual(escalated, ["SLICE-2"]);
  } finally {
    cleanup();
  }
});

test("processTicket escalates when Reviewer rejects all rounds and records escalated review span", async () => {
  const { ctx, cleanup, readSpans } = makeTempContext();
  try {
    let reviewRounds = 0;
    let fixCalls = 0;
    const escalated: Array<{ id: string; reason: string }> = [];

    const ops: SliceRunnerOps = {
      runWatched: async (p) => {
        if (p.phase === "fix") fixCalls += 1;
        return { ok: true, decomposed: false };
      },
      runVerify: async () => ({ guardExit: 0, guardOut: "", checkExit: 0, checkOut: "" }),
      runPow: async () => null,
      runReview: async () => {
        reviewRounds += 1;
        return { reviewStdout: REJECT_VERDICT, postCheckExit: 0, postCheckOut: "" };
      },
      isAhead: () => true,
      escalate: (id, reason) => escalated.push({ id, reason }),
    };

    const res = await processTicket(TICKET_A, 1, ctx, ops);
    assert.deepEqual(res, { approved: false, decomposed: false });
    assert.equal(reviewRounds, 2);
    assert.equal(fixCalls, 1);
    assert.equal(escalated.length, 1);
    assert.match(escalated[0]!.reason, /Empty input crashes parser/u);

    const reviewSpans = readSpans().filter((s) => s.phase === "review");
    assert.deepEqual(
      reviewSpans.map((s) => s.outcome),
      ["fail", "escalated"],
    );
  } finally {
    cleanup();
  }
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
    const hostFailOk = await mergeAndVerifyBatch([TICKET_A], 2, ctx, {
      ...baseOps,
      runHostChecks: () => false,
    });
    assert.equal(hostFailOk, false);
    assert.deepEqual(rollbacks, ["abc1234deadbeef"]);
    assert.deepEqual(escalations, ["SLICE-1"]);

    // 3. Multi-branch Cross-Slice Auditor rejects -> atomic rollback, then salvages 1 clean solo slice and parks the other
    rollbacks.length = 0;
    escalations.length = 0;
    const auditFailOk = await mergeAndVerifyBatch([TICKET_A, TICKET_B], 3, ctx, {
      ...baseOps,
      runCrossSliceAudit: async () => REJECT_VERDICT,
    });
    assert.equal(auditFailOk, true);
    assert.deepEqual(rollbacks, ["abc1234deadbeef"]);
    assert.deepEqual(escalations, ["SLICE-2"]);
    assert.equal(ctx.dashboard.getState().slices.find((s) => s.id === "SLICE-1")?.stage, "merged");

    const spans = readSpans();
    assert.ok(spans.some((s) => s.phase === "merge" && s.outcome === "rollback"));
    assert.ok(spans.some((s) => s.phase === "host_check" && s.outcome === "rollback"));
    assert.ok(spans.some((s) => s.phase === "post_merge_audit" && s.outcome === "rollback"));
  } finally {
    cleanup();
  }
});

test("Issue #39: aborted Fixer leaves Reviewer finding unresolved (escalated, never fixed) and retains it in handoff", async () => {
  const { ctx, cleanup } = makeTempContext();
  try {
    const escalations: Array<{ id: string; reason: string }> = [];
    const ops: SliceRunnerOps = {
      runWatched: async (p) => {
        if (p.phase === "fix") {
          ctx.dashboard.upsertSlice(p.ticket.id, {
            stage: "needs_human",
            pmSummary: "Escalated to human review: Drift Watchdog tool-call cap hit",
          });
          return { ok: false, decomposed: false };
        }
        return { ok: true, decomposed: false };
      },
      runVerify: async () => ({ guardExit: 0, guardOut: "", checkExit: 0, checkOut: "" }),
      runPow: async () => null,
      runReview: async () => ({ reviewStdout: REJECT_VERDICT, postCheckExit: 0, postCheckOut: "" }),
      isAhead: () => true,
      escalate: (id, reason, dash) => {
        escalations.push({ id, reason });
        dash.upsertSlice(id, { stage: "needs_human", pmSummary: reason });
      },
    };

    const res = await processTicket({ ...TICKET_A, splitDepth: 1 }, 1, ctx, ops);
    assert.deepEqual(res, { approved: false, decomposed: false });

    const slice = ctx.dashboard.getState().slices.find((s) => s.id === "SLICE-1");
    assert.equal(slice?.stage, "needs_human");
    const reviewChallenges = (slice?.challenges ?? []).filter((c) => c.source === "reviewer");
    assert.equal(reviewChallenges.length, 1);
    assert.equal(reviewChallenges[0]?.outcome, "escalated");
    assert.match(reviewChallenges[0]!.finding, /Empty input crashes parser/u);
    assert.equal(escalations.length, 1);
    assert.match(escalations[0]!.reason, /Drift Watchdog tool-call cap hit/u);
    assert.match(escalations[0]!.reason, /Empty input crashes parser/u);
  } finally {
    cleanup();
  }
});

test("Issue #39: Reviewer finding is marked fixed only after subsequent Reviewer round approves", async () => {
  const { ctx, cleanup } = makeTempContext();
  try {
    let reviewCalls = 0;
    const ops: SliceRunnerOps = {
      runWatched: async () => ({ ok: true, decomposed: false }),
      runVerify: async () => ({ guardExit: 0, guardOut: "", checkExit: 0, checkOut: "" }),
      runPow: async () => null,
      runReview: async () => {
        reviewCalls += 1;
        return {
          reviewStdout: reviewCalls === 1 ? REJECT_VERDICT : APPROVE_VERDICT,
          postCheckExit: 0,
          postCheckOut: "",
        };
      },
      isAhead: () => true,
      escalate: () => {
        throw new Error("Should not escalate when round 2 approves");
      },
    };

    const res = await processTicket(TICKET_A, 1, ctx, ops);
    assert.deepEqual(res, { approved: true, decomposed: false });
    const slice = ctx.dashboard.getState().slices.find((s) => s.id === "SLICE-1");
    const reviewChallenges = (slice?.challenges ?? []).filter((c) => c.source === "reviewer");
    assert.equal(reviewChallenges.length, 1);
    assert.equal(reviewChallenges[0]?.outcome, "fixed");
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
  assert.equal(ok.fileRefCount, 3);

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

test("processTicket pre-splits oversized depth-0 ticket BEFORE booting Builder container", async () => {
  const { ctx, cleanup } = makeTempContext();
  try {
    let builderCalls = 0;
    let preSplitCalls = 0;
    const ops: SliceRunnerOps = {
      inspectTicketSize: () => ({
        oversized: true,
        criteriaCount: 8,
        fileRefCount: 6,
        nonEmptyLines: 90,
        reasons: ["8 acceptance criteria exceeds upfront limit of 5"],
      }),
      preSplit: async () => {
        preSplitCalls += 1;
        return true;
      },
      runWatched: async () => {
        builderCalls += 1;
        return { ok: true, decomposed: false };
      },
      runVerify: async () => ({ guardExit: 0, guardOut: "", checkExit: 0, checkOut: "" }),
      runPow: async () => null,
      runReview: async () => ({ reviewStdout: APPROVE_VERDICT, postCheckExit: 0, postCheckOut: "" }),
      isAhead: () => true,
      escalate: () => {},
    };

    const res = await processTicket({ ...TICKET_A, splitDepth: 0 }, 1, ctx, ops);
    assert.deepEqual(res, { approved: false, decomposed: true });
    assert.equal(preSplitCalls, 1);
    assert.equal(builderCalls, 0);
  } finally {
    cleanup();
  }
});

test("Issue #42: narrowing blockers earn 1 final 3rd review round; unchanged blockers stop at 2 with structured stopReason", async () => {
  assert.equal(hasReviewProgress(["A", "B"], ["B"]), true);
  assert.equal(hasReviewProgress(["A", "B"], ["A", "B"]), false);

  // 1. Narrowing blockers -> granted round 3 -> approved!
  const run1 = makeTempContext();
  try {
    let rounds = 0;
    const verdicts = [
      '<verdict>{"approved":false,"severity":"blocking","summary":"2 gaps","blockingIssues":["Missing null check","Missing replay test"]}</verdict>',
      '<verdict>{"approved":false,"severity":"blocking","summary":"1 gap left","blockingIssues":["Missing replay test"]}</verdict>',
      APPROVE_VERDICT,
    ];
    const ops: SliceRunnerOps = {
      runWatched: async () => ({ ok: true, decomposed: false }),
      runVerify: async () => ({ guardExit: 0, guardOut: "", checkExit: 0, checkOut: "" }),
      runPow: async () => null,
      runReview: async () => ({ reviewStdout: verdicts[rounds++]!, postCheckExit: 0, postCheckOut: "" }),
      isAhead: () => true,
      escalate: () => {
        throw new Error("Should approve on bonus round 3");
      },
    };
    const res = await processTicket(TICKET_A, 1, run1.ctx, ops);
    assert.deepEqual(res, { approved: true, decomposed: false });
    assert.equal(rounds, 3);
  } finally {
    run1.cleanup();
  }

  // 2. Unchanged blockers -> stop after 2 completed rounds with stopReason = review_limit_reached
  const run2 = makeTempContext();
  try {
    let rounds = 0;
    let capturedStopReason: string | undefined;
    const ops: SliceRunnerOps = {
      runWatched: async () => ({ ok: true, decomposed: false }),
      runVerify: async () => ({ guardExit: 0, guardOut: "", checkExit: 0, checkOut: "" }),
      runPow: async () => null,
      runReview: async () => {
        rounds += 1;
        return { reviewStdout: REJECT_VERDICT, postCheckExit: 0, postCheckOut: "" };
      },
      isAhead: () => true,
      escalate: (_id, _reason, _dash, _py, meta) => {
        capturedStopReason = meta?.stopReason;
      },
    };
    const res = await processTicket(TICKET_B, 1, run2.ctx, ops);
    assert.deepEqual(res, { approved: false, decomposed: false });
    assert.equal(rounds, 2);
    assert.equal(capturedStopReason, "review_limit_reached");
  } finally {
    run2.cleanup();
  }
});

test("Issue #42: Reviewer infrastructure error retries once without consuming review round, and escalates as infrastructure_error if persistent", async () => {
  // 1. Transient Docker session-export failure on attempt 1 -> retries and approves without losing a review round
  const run1 = makeTempContext();
  try {
    let calls = 0;
    const ops: SliceRunnerOps = {
      runWatched: async () => ({ ok: true, decomposed: false }),
      runVerify: async () => ({ guardExit: 0, guardOut: "", checkExit: 0, checkOut: "" }),
      runPow: async () => null,
      runReview: async () => {
        calls += 1;
        if (calls === 1) throw new Error("Docker cp failed exporting Codex session log");
        return { reviewStdout: APPROVE_VERDICT, postCheckExit: 0, postCheckOut: "" };
      },
      isAhead: () => true,
      escalate: () => {
        throw new Error("Should recover on bounded infra retry");
      },
    };
    const res = await processTicket(TICKET_A, 1, run1.ctx, ops);
    assert.deepEqual(res, { approved: true, decomposed: false });
    assert.equal(calls, 2);
  } finally {
    run1.cleanup();
  }

  // 2. Persistent infra failure -> escalates with stopReason = infrastructure_error (not review_limit_reached)
  const run2 = makeTempContext();
  try {
    let capturedMeta: { stopReason?: string; lastPhase?: string; branch?: string } | undefined;
    const ops: SliceRunnerOps = {
      runWatched: async () => ({ ok: true, decomposed: false }),
      runVerify: async () => ({ guardExit: 0, guardOut: "", checkExit: 0, checkOut: "" }),
      runPow: async () => null,
      runReview: async () => {
        throw new Error("Docker Desktop WSL session log copy failed");
      },
      isAhead: () => true,
      escalate: (_id, _reason, _dash, _py, meta) => {
        capturedMeta = meta;
      },
    };
    const res = await processTicket(TICKET_B, 1, run2.ctx, ops);
    assert.deepEqual(res, { approved: false, decomposed: false });
    assert.equal(capturedMeta?.stopReason, "infrastructure_error");
    assert.equal(capturedMeta?.lastPhase, "review");
    assert.equal(capturedMeta?.branch, "sandcastle/slice-2");
  } finally {
    run2.cleanup();
  }
});

test("Continuity upgrades: smart 2nd auto-split applies only to size/file explosions, never thrash or timeout", () => {
  assert.equal(getMaxAutoSplits("diff_size_explosion"), 2);
  assert.equal(getMaxAutoSplits("diff_file_explosion"), 2);
  assert.equal(getMaxAutoSplits("thrash_loop"), 1);
  assert.equal(getMaxAutoSplits("wall_clock_timeout"), 1);
  assert.equal(getMaxAutoSplits("tool_call_limit"), 1);
  assert.equal(getMaxAutoSplits("context_rot"), 1);
});

test("Continuity upgrades: soft diff warning forwards to Reviewer and review_limit_reached generates 1-page HTML Decision Brief", async () => {
  const { ctx, cleanup } = makeTempContext();
  let briefPath: string | null = null;
  try {
    let seenWarning: string | null | undefined;
    let capturedNextAction: string | undefined;
    const ops: SliceRunnerOps = {
      runWatched: async () => ({
        ok: true,
        decomposed: false,
        softDiffWarning: "Diff is 435 weighted lines (soft zone 401–550)",
      }),
      runVerify: async () => ({ guardExit: 0, guardOut: "", checkExit: 0, checkOut: "" }),
      runPow: async () => null,
      runReview: async (p) => {
        seenWarning = p.softDiffWarning;
        return { reviewStdout: REJECT_VERDICT, postCheckExit: 0, postCheckOut: "" };
      },
      isAhead: () => true,
      escalate: (_id, _reason, _dash, _py, meta) => {
        capturedNextAction = meta?.nextAction;
      },
    };

    const res = await processTicket(TICKET_A, 1, ctx, ops);
    assert.deepEqual(res, { approved: false, decomposed: false });
    assert.match(seenWarning ?? "", /435 weighted lines/u);
    assert.match(capturedNextAction ?? "", /Open Decision Brief/u);
    const match = /\(([^)]+factory-decision-[^)]+\.html)\)/u.exec(capturedNextAction ?? "");
    assert.ok(match?.[1], "Expected Decision Brief HTML path in nextAction");
    briefPath = match[1];
    assert.equal(existsSync(briefPath), true);
    const html = readFileSync(briefPath, "utf8");
    assert.match(html, /Option A/u);
    assert.match(html, /Option B/u);
    assert.match(html, /Option C/u);
    assert.match(html, /Empty input crashes parser/u);
  } finally {
    if (briefPath && existsSync(briefPath)) rmSync(briefPath, { force: true });
    cleanup();
  }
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

    const ok = await mergeAndVerifyBatch([TICKET_A, TICKET_B], 1, ctx, ops);
    assert.equal(ok, true);
    assert.deepEqual(escalations, ["SLICE-2"]);
    assert.equal(ctx.dashboard.getState().slices.find((s) => s.id === "SLICE-1")?.stage, "merged");
    assert.equal(rollbacks.length, 2); // 1 batch rollback + 1 solo rollback for SLICE-2
  } finally {
    cleanup();
  }
});
