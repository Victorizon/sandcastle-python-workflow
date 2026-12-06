import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after, before, describe } from "node:test";
import { fileURLToPath } from "node:url";
import { Context } from "@temporalio/activity";
import { TestWorkflowEnvironment } from "@temporalio/testing";
import { Worker } from "@temporalio/worker";
import { writeAttentionFile } from "./notify-operator.js";
import { assessStrategicRisk } from "./preflight.js";
import { createSandcastleActivities } from "./temporal-activities.js";
import {
  classifyStopDeterministically,
  enforceStrategistSafety,
  writeTopDownDecisionBrief,
} from "./temporal-strategist.js";
import {
  type SandcastleActivities,
  type TrackerTicketSnapshot,
  extractTicketLineBudget,
  isDiffSizeOnlyVerdict,
} from "./temporal-types.js";
import {
  getGoalStateQuery,
  getSliceStateQuery,
  goalWorkflow,
  humanDecisionSignal,
  sliceWorkflow,
} from "./temporal-workflows.js";

const WORKFLOWS_PATH = fileURLToPath(new URL("./temporal-workflows.ts", import.meta.url));

const TICKET_1: TrackerTicketSnapshot = {
  id: "refactor/01",
  title: "Pin legacy behavior",
  status: "open",
  blockedBy: [],
  splitDepth: 0,
  branch: "sandcastle/refactor-01",
};

const TICKET_2: TrackerTicketSnapshot = {
  id: "refactor/02",
  title: "Migrate caller A",
  status: "open",
  blockedBy: ["refactor/01"],
  splitDepth: 0,
  branch: "sandcastle/refactor-02",
};

function makeStubActivities(
  overrides: Partial<SandcastleActivities> = {},
): SandcastleActivities {
  return {
    loadTrackerGraph: async () => ({
      tickets: [],
      readyIds: [],
      blockedIds: [],
      resolvedIds: [],
      needsHumanIds: [],
      hasCycles: false,
    }),
    reconcileSliceGit: async () => ({
      baseSha: "base111",
      candidateSha: null,
      hasUncommittedEdits: false,
    }),
    runBuilderPhase: async () => ({
      ok: true,
      decomposed: false,
      candidateSha: "cand222",
      savedCommitOnToolCap: false,
      softDiffWarning: null,
    }),
    runVerifyPhase: async () => ({
      passed: true,
      tamperBlocked: false,
      candidateSha: "cand222",
    }),
    runPowPhase: async () => ({
      status: "available",
      summary: "All probes passed",
      evidenceText: "PoW PASS",
    }),
    runReviewPhase: async () => ({
      approved: true,
      postCheckPassed: true,
      summary: "Clean slice",
      findings: [],
      diffSizeOnly: false,
    }),
    runFixPhase: async () => ({
      ok: true,
      decomposed: false,
      candidateSha: "cand333",
      savedCommitOnToolCap: false,
      softDiffWarning: null,
    }),
    runSplitPhase: async () => ({ decomposed: true, summary: "Split cleanly" }),
    mergeAndVerifyBatch: async ({ tickets }) => ({
      shippedIds: tickets.map((t) => t.id),
      blockedIds: [],
      rolledBack: false,
      hostOnlyFailure: false,
    }),
    runFinalGoalGate: async () => ({ passed: true, summary: "All host gates PASS" }),
    recordHostFailureHandoff: async () => {},
    runStrategistTriage: async () => ({
      classification: "strategic",
      mode: "creative_requires_approval",
      recommendedAction: "approve_diff_exception",
      rationale: "Diff-size-only stop on replay-verified candidate; recommend 1-time exception.",
      creativeSteps: ["Approve diff exception for candidate SHA"],
    }),
    notifyOperator: async () => {},
    ...overrides,
  };
}

const SHARED_TASK_QUEUE = "test-sandcastle-shared";
const activityRegistry = new Map<string, SandcastleActivities>();

function resolveTestActivities(): SandcastleActivities {
  const wfId = Context.current().info.workflowExecution?.workflowId ?? "";
  const exact = activityRegistry.get(wfId);
  if (exact) return exact;
  for (const [prefix, acts] of activityRegistry) {
    if (wfId.startsWith(`${prefix}-w`)) return acts;
  }
  throw new Error(`No test activities registered for workflowId="${wfId}"`);
}

function makeRoutedActivities(): SandcastleActivities {
  return {
    loadTrackerGraph: () => resolveTestActivities().loadTrackerGraph(),
    reconcileSliceGit: (branch, ticketId) => resolveTestActivities().reconcileSliceGit(branch, ticketId),
    runBuilderPhase: (params) => resolveTestActivities().runBuilderPhase(params),
    runVerifyPhase: (params) => resolveTestActivities().runVerifyPhase(params),
    runPowPhase: (params) => resolveTestActivities().runPowPhase(params),
    runReviewPhase: (params) => resolveTestActivities().runReviewPhase(params),
    runFixPhase: (params) => resolveTestActivities().runFixPhase(params),
    runSplitPhase: (params) => resolveTestActivities().runSplitPhase(params),
    mergeAndVerifyBatch: (params) => resolveTestActivities().mergeAndVerifyBatch(params),
    runFinalGoalGate: (params) => resolveTestActivities().runFinalGoalGate(params),
    recordHostFailureHandoff: (params) => resolveTestActivities().recordHostFailureHandoff(params),
    runStrategistTriage: (params) => resolveTestActivities().runStrategistTriage(params),
    notifyOperator: (params) => resolveTestActivities().notifyOperator(params),
  };
}

async function withTestActivities<T>(
  workflowId: string,
  overrides: Partial<SandcastleActivities>,
  fn: () => Promise<T>,
): Promise<T> {
  if (activityRegistry.has(workflowId)) {
    throw new Error(`Duplicate active test registration for workflowId="${workflowId}"`);
  }
  activityRegistry.set(workflowId, makeStubActivities(overrides));
  try {
    return await fn();
  } finally {
    activityRegistry.delete(workflowId);
  }
}

test("Strategist safety boundary forces strategic/creative/zero-budget proposals to pause for human approval", () => {
  // Strategic classification ALWAYS downgrades to creative_requires_approval, even on retry_with_repro!
  const strategicBlocked = enforceStrategistSafety(
    {
      classification: "strategic",
      mode: "autonomous_safe",
      recommendedAction: "retry_with_repro",
      rationale: "Need to decide public contract",
      reproOrHint: "pick format A or B",
      creativeSteps: [],
    },
    3,
  );
  assert.equal(strategicBlocked.mode, "creative_requires_approval");

  // Even if LLM claims autonomous_safe on a diff exception, safety boundary downgrades it
  const downgraded = enforceStrategistSafety(
    {
      classification: "tactical",
      mode: "autonomous_safe",
      recommendedAction: "approve_diff_exception",
      rationale: "214 lines is close enough",
      creativeSteps: [],
    },
    3,
  );
  assert.equal(downgraded.mode, "creative_requires_approval");

  // Zero budget also forces pause even for tactical retry_with_repro
  const zeroBudget = enforceStrategistSafety(
    {
      classification: "tactical",
      mode: "autonomous_safe",
      recommendedAction: "retry_with_repro",
      rationale: "Try one more time",
      reproOrHint: "fix counter",
      creativeSteps: [],
    },
    0,
  );
  assert.equal(zeroBudget.mode, "creative_requires_approval");

  // Tactical + positive budget + retry_with_repro is allowed autonomously
  const allowed = enforceStrategistSafety(
    {
      classification: "tactical",
      mode: "autonomous_safe",
      recommendedAction: "retry_with_repro",
      rationale: "Clear repro",
      reproOrHint: "fix counter",
      creativeSteps: [],
    },
    2,
  );
  assert.equal(allowed.mode, "autonomous_safe");
});

test("Upfront Strategic Router, Top-Down Narrative HTML Brief, and Unified Attention Notifier work end-to-end", () => {
  // 1. Strategic risk detector flags open-decision language and uncited ADR edits
  const risk1 = assessStrategicRisk("# Ticket\nWe need to decide whether to break the JSON schema (TBD).");
  assert.equal(risk1.strategic, true);
  assert.equal(risk1.reasons.length, 1);

  const risk2 = assessStrategicRisk("# Ticket\nUpdate `src/parser.py` per REQ-001 and add unit test.");
  assert.equal(risk2.strategic, false);

  // 2. Top-Down Narrative Brief HTML renders all 4 sections
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "sandcastle-narrative-"));
  try {
    const briefPath = writeTopDownDecisionBrief({
      ticket: TICKET_1,
      candidateSha: "abc999",
      reason: "Contract ambiguity between caller A and caller B",
      logsDir: tmpDir,
      proposal: {
        classification: "strategic",
        mode: "creative_requires_approval",
        recommendedAction: "custom_proposal",
        rationale: "Callers disagree on null handling; human product choice required.",
        creativeSteps: [],
        narrative: {
          mainGoal: "Refactor parser cleanly without breaking downstream reports.",
          journeyProgress: "1 of 4 slices merged; 2 downstream slices waiting on this decision.",
          plainEnglishProblem: "Caller A expects empty list on missing field; Caller B expects error.",
          options: [
            {
              label: "Option A (Recommended) — Fail closed with structured error",
              tradeOff: "Matches ADR-0002; Caller A gets updated in slice 4.",
              signalAction: "retry_with_hint",
              hint: "Fail closed on missing field",
            },
          ],
        },
      },
    });
    assert.ok(briefPath && existsSync(briefPath));
    const html = readFileSync(briefPath, "utf8");
    assert.match(html, /1\. The Main Goal/u);
    assert.match(html, /2\. Where We Are in the Journey/u);
    assert.match(html, /3\. What Happened \(Plain English\)/u);
    assert.match(html, /4\. Your Options/u);
    assert.match(html, /Fail closed with structured error/u);

    // 3. Unified Attention Notifier writes ATTENTION_NEEDED.md and clears it on complete
    const attPath = writeAttentionFile({
      level: "decision_needed",
      title: "Strategic decision needed on refactor/01",
      summary: "Callers disagree on null handling.",
      sliceId: TICKET_1.id,
      briefPath,
      logsDir: tmpDir,
    });
    assert.equal(existsSync(attPath), true);
    assert.match(readFileSync(attPath, "utf8"), /Strategic decision needed/u);

    writeAttentionFile({
      level: "complete",
      title: "Goal complete",
      summary: "All slices merged.",
      logsDir: tmpDir,
    });
    assert.equal(existsSync(attPath), false);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Deterministic Tactical-vs-Strategic classifier locks repeated findings, tamper, diff-size, and contract signals", () => {
  // 1. Clean first-time tactical finding with remaining budget -> NOT forced strategic
  const clean = classifyStopDeterministically({
    reason: "Review round 1 found missing null guard",
    openFindings: [{ id: "null-guard", summary: "Empty list raises IndexError", seenCount: 1 }],
    budgetRemaining: 2,
  });
  assert.equal(clean.forcedStrategic, false);

  // 2. Same finding seen twice (survived a Fixer pass) -> hard-locked strategic!
  const repeated = classifyStopDeterministically({
    reason: "Review round 2 failed",
    openFindings: [{ id: "null-guard", summary: "Empty list raises IndexError", seenCount: 2 }],
    budgetRemaining: 2,
  });
  assert.equal(repeated.forcedStrategic, true);
  assert.match(repeated.lockReasons[0] ?? "", /Repeated finding/u);

  // Even if LLM says tactical + autonomous_safe, deterministic lock overrides it!
  const overridden = enforceStrategistSafety(
    {
      classification: "tactical",
      mode: "autonomous_safe",
      recommendedAction: "retry_with_repro",
      rationale: "Try fixing again",
      reproOrHint: "check empty list",
      creativeSteps: [],
    },
    2,
    repeated,
  );
  assert.equal(overridden.classification, "strategic");
  assert.equal(overridden.mode, "creative_requires_approval");

  // 3. Tamper lock, diff-size-only, >= 4 findings, and contract/runtime mismatch all hard-lock strategic
  assert.equal(
    classifyStopDeterministically({
      reason: "Blocked by test_guard.py tamper lock",
      openFindings: [],
      budgetRemaining: 3,
    }).forcedStrategic,
    true,
  );
  assert.equal(
    classifyStopDeterministically({
      reason: "Diff-size-only review stop on abc1234",
      openFindings: [],
      budgetRemaining: 3,
    }).forcedStrategic,
    true,
  );
  assert.equal(
    classifyStopDeterministically({
      reason: "Review failed",
      openFindings: [{ id: "schema-break", summary: "Changes public API schema", seenCount: 1 }],
      budgetRemaining: 3,
    }).forcedStrategic,
    true,
  );

  // 4. Split proposed at max splitDepth (2) is downgraded to creative_requires_approval
  const doomedSplit = enforceStrategistSafety(
    {
      classification: "tactical",
      mode: "autonomous_safe",
      recommendedAction: "split",
      rationale: "Split into smaller slices",
      creativeSteps: [],
    },
    3,
    undefined,
    2,
  );
  assert.equal(doomedSplit.mode, "creative_requires_approval");
  assert.match(doomedSplit.rationale, /Auto-split depth 2\/2 already reached/u);
});

test("Issue #59: source-line citations never trigger diffSizeOnly; actual over-budget size-only does; mixed verdicts stay tactical", () => {
  const budget = extractTicketLineBudget("## Target\nKeep diff fewer than 200 changed lines.", 400);
  assert.equal(budget, 200);

  // 1. Source-line citation on an in-budget diff (199 <= 200) -> NOT diffSizeOnly!
  const sourceLineCitation = isDiffSizeOnlyVerdict({
    findings: [
      {
        id: "parser-line-17",
        summary: "parser.py line 17 incorrectly attributes this warning to the previous record",
        seenCount: 1,
      },
    ],
    postCheckPassed: true,
    measuredRawLines: 199,
    measuredWeightedLines: 140,
    lineBudget: budget,
  });
  assert.equal(sourceLineCitation, false);

  // 2. Actual diff-size-only finding on an over-budget diff (214 > 200) -> diffSizeOnly!
  const realSizeStop = isDiffSizeOnlyVerdict({
    findings: [
      {
        id: "diff-214",
        summary: "214 lines exceeds under-200 target",
        seenCount: 1,
      },
    ],
    postCheckPassed: true,
    measuredRawLines: 214,
    measuredWeightedLines: 180,
    lineBudget: budget,
  });
  assert.equal(realSizeStop, true);

  // 3. Mixed size + correctness verdict -> NOT diffSizeOnly (never bypass correctness finding!)
  const mixedVerdict = isDiffSizeOnlyVerdict({
    findings: [
      { id: "diff-214", summary: "214 lines exceeds under-200 target", seenCount: 1 },
      { id: "null-bug", summary: "Missing diagnostic count on empty record", seenCount: 1 },
    ],
    postCheckPassed: true,
    measuredRawLines: 214,
    measuredWeightedLines: 180,
    lineBudget: budget,
  });
  assert.equal(mixedVerdict, false);
});

describe("Temporal workflow integration", () => {
  let testEnv: TestWorkflowEnvironment;
  let worker: Worker;
  let workerRunPromise: Promise<void>;
  let workerFatalError: unknown = null;

  before(async () => {
    testEnv = await TestWorkflowEnvironment.createLocal();
    worker = await Worker.create({
      connection: testEnv.nativeConnection,
      taskQueue: SHARED_TASK_QUEUE,
      workflowsPath: WORKFLOWS_PATH,
      activities: makeRoutedActivities(),
    });
    workerRunPromise = worker.run().catch((err: unknown) => {
      workerFatalError = err;
    });
  });

  after(async () => {
    try {
      if (worker?.getState() === "RUNNING") {
        worker.shutdown();
      }
      await workerRunPromise;
    } finally {
      await testEnv?.teardown();
    }
    if (workerFatalError !== null) {
      throw workerFatalError;
    }
  });

  test("Temporal goalWorkflow auto-continues across waves as dependencies unlock and completes only after final gate", async () => {
    const resolved = new Set<string>();
    let finalGateCalls = 0;
    const result = await withTestActivities(
      "goal-auto-continue-1",
      {
        loadTrackerGraph: async () => {
          const t1 = { ...TICKET_1, status: resolved.has(TICKET_1.id) ? "resolved" : "open" };
          const t2 = { ...TICKET_2, status: resolved.has(TICKET_2.id) ? "resolved" : "open" };
          const readyIds: string[] = [];
          const blockedIds: string[] = [];
          if (!resolved.has(TICKET_1.id)) readyIds.push(TICKET_1.id);
          if (!resolved.has(TICKET_2.id)) {
            if (resolved.has(TICKET_1.id)) readyIds.push(TICKET_2.id);
            else blockedIds.push(TICKET_2.id);
          }
          return {
            tickets: [t1, t2],
            readyIds,
            blockedIds,
            resolvedIds: [...resolved],
            needsHumanIds: [],
            hasCycles: false,
          };
        },
        mergeAndVerifyBatch: async ({ tickets }) => {
          for (const t of tickets) resolved.add(t.id);
          return {
            shippedIds: tickets.map((t) => t.id),
            blockedIds: [],
            rolledBack: false,
            hostOnlyFailure: false,
          };
        },
        runFinalGoalGate: async () => {
          finalGateCalls += 1;
          return { passed: true, summary: "Final check.py PASS" };
        },
      },
      () =>
        testEnv.client.workflow.execute(goalWorkflow, {
          taskQueue: SHARED_TASK_QUEUE,
          workflowId: "goal-auto-continue-1",
          args: [{ goalId: "goal-auto-continue-1", imageName: "img", maxConcurrency: 2, maxWaves: 5 }],
        }),
    );

    assert.equal(result.outcome, "goal_complete");
    assert.equal(result.wave, 2);
    assert.deepEqual(result.resolvedIds, ["refactor/01", "refactor/02"]);
    assert.equal(finalGateCalls, 1);
  });

  test("Temporal sliceWorkflow salvages tool-cap commit, retries PoW export once, and resumes on human diff-exception signal", async () => {
    let builderCalls = 0;
    let verifyCalls = 0;
    let powCalls = 0;
    let operatorNotified = false;
    const result = await withTestActivities(
      "slice-signal-1",
      {
        runBuilderPhase: async () => {
          builderCalls += 1;
          // Tool cap hit AFTER committing cand-salvage -> workflow must salvage & jump straight to verify!
          return {
            ok: false,
            decomposed: false,
            candidateSha: "cand-salvage",
            savedCommitOnToolCap: true,
            softDiffWarning: null,
            failureReason: "tool_call_limit",
          };
        },
        runVerifyPhase: async () => {
          verifyCalls += 1;
          return { passed: true, tamperBlocked: false, candidateSha: "cand-salvage" };
        },
        runPowPhase: async () => {
          powCalls += 1;
          // Both attempts fail export -> recorded as unavailable, NOT a defect verdict
          return { status: "unavailable", summary: "Export failed", evidenceText: "Check unavailable" };
        },
        runReviewPhase: async () => ({
          approved: false,
          postCheckPassed: true,
          summary: "Diff is 214 lines vs 200-line target; behavior matches replay.",
          findings: [{ id: "diff-size-214", summary: "214 lines exceeds under-200 target", seenCount: 1 }],
          diffSizeOnly: true,
        }),
        notifyOperator: async () => {
          operatorNotified = true;
        },
      },
      async () => {
        const handle = await testEnv.client.workflow.start(sliceWorkflow, {
          taskQueue: SHARED_TASK_QUEUE,
          workflowId: "slice-signal-1",
          args: [{ ticket: TICKET_1, imageName: "img", lineageBudget: 3 }],
        });

        // Poll query until paused_for_human AND notifyOperator has run (avoids signaling before pendingDecision=null)
        let state = await handle.query(getSliceStateQuery);
        for (let i = 0; i < 100 && (!operatorNotified || state.phase !== "paused_for_human"); i++) {
          await new Promise((r) => setTimeout(r, 20));
          state = await handle.query(getSliceStateQuery);
        }
        await new Promise((r) => setTimeout(r, 80));
        assert.equal(state.phase, "paused_for_human");
        assert.equal(state.powStatus, "unavailable");
        assert.equal(state.candidateSha, "cand-salvage");
        assert.match(state.pendingDecisionReason ?? "", /Diff-size-only/u);

        // Operator sends explicit 1-time diff exception for the exact candidate SHA
        await handle.signal(humanDecisionSignal, {
          action: "approve_diff_exception",
          approvedSha: "cand-salvage",
        });
        return handle.result();
      },
    );

    assert.equal(result.outcome, "ready_to_merge");
    assert.equal(result.candidateSha, "cand-salvage");
    assert.equal(builderCalls, 1);
    assert.equal(verifyCalls, 1);
    assert.equal(powCalls, 2); // 1 initial + 1 bounded retry
  });

  test("Temporal sliceWorkflow skips Builder when reconciling an existing verified candidate and invalidates on baseSha change", async () => {
    let builderCalls = 0;
    let verifyCalls = 0;
    const result = await withTestActivities(
      "slice-reconcile-1",
      {
        reconcileSliceGit: async () => ({
          baseSha: "base-NEW", // Changed from initialBaseSha -> must invalidate initialVerifiedSha!
          candidateSha: "cand-existing",
          hasUncommittedEdits: false,
        }),
        runBuilderPhase: async () => {
          builderCalls += 1;
          return {
            ok: true,
            decomposed: false,
            candidateSha: "cand-existing",
            savedCommitOnToolCap: false,
            softDiffWarning: null,
          };
        },
        runVerifyPhase: async () => {
          verifyCalls += 1;
          return { passed: true, tamperBlocked: false, candidateSha: "cand-existing" };
        },
      },
      () =>
        testEnv.client.workflow.execute(sliceWorkflow, {
          taskQueue: SHARED_TASK_QUEUE,
          workflowId: "slice-reconcile-1",
          args: [
            {
              ticket: TICKET_1,
              imageName: "img",
              lineageBudget: 3,
              initialBaseSha: "base-OLD",
              initialVerifiedSha: "cand-existing",
            },
          ],
        }),
    );

    assert.equal(result.outcome, "ready_to_merge");
    assert.equal(builderCalls, 0); // Skipped Builder because candidate commit already exists!
    assert.equal(verifyCalls, 1); // Re-ran Verifier because baseSha changed!
  });

  test("Temporal goalWorkflow captures Docker vs Host Python runtime signatures on host-only rollback", async () => {
    let handoffRecorded = false;
    let recordedHostPy = "";
    let recordedDockerPy = "";
    let waveCalls = 0;

    const result = await withTestActivities(
      "goal-host-rollback-1",
      {
        loadTrackerGraph: async () => {
          waveCalls += 1;
          if (waveCalls === 1) {
            return {
              tickets: [TICKET_1],
              readyIds: [TICKET_1.id],
              blockedIds: [],
              resolvedIds: [],
              needsHumanIds: [],
              hasCycles: false,
            };
          }
          return {
            tickets: [{ ...TICKET_1, status: "ready-for-human" }],
            readyIds: [],
            blockedIds: [],
            resolvedIds: [],
            needsHumanIds: [TICKET_1.id],
            hasCycles: false,
          };
        },
        mergeAndVerifyBatch: async ({ tickets }) => ({
          shippedIds: [],
          blockedIds: tickets.map((t) => t.id),
          rolledBack: true,
          hostOnlyFailure: true,
          failureDetails: "RecursionError cutoff differed on 1000-level JSON",
          runtimeSignature: { hostPython: "Python 3.12.3", dockerPython: "Python 3.11.2" },
        }),
        recordHostFailureHandoff: async ({ runtimeSignature }) => {
          handoffRecorded = true;
          recordedHostPy = runtimeSignature?.hostPython ?? "";
          recordedDockerPy = runtimeSignature?.dockerPython ?? "";
        },
      },
      () =>
        testEnv.client.workflow.execute(goalWorkflow, {
          taskQueue: SHARED_TASK_QUEUE,
          workflowId: "goal-host-rollback-1",
          args: [{ goalId: "goal-host-rollback-1", imageName: "img", maxConcurrency: 1, maxWaves: 3 }],
        }),
    );

    assert.equal(result.outcome, "awaiting_human");
    assert.equal(handoffRecorded, true);
    assert.equal(recordedHostPy, "Python 3.12.3");
    assert.equal(recordedDockerPy, "Python 3.11.2");
    assert.equal(result.lastHostFailure?.runtimeSignature?.hostPython, "Python 3.12.3");
  });

  test("PR #56: Child pause projects into parent goalWorkflow (awaitingHumanIds) and doomed auto-split is never dispatched", async () => {
    const resolved = new Set<string>();
    let splitCalls = 0;
    let operatorNotified = false;
    const depth2Ticket: TrackerTicketSnapshot = { ...TICKET_1, splitDepth: 2 };

    const finalGoal = await withTestActivities(
      "goal-pr56-1",
      {
        loadTrackerGraph: async () => ({
          tickets: [{ ...depth2Ticket, status: resolved.has(depth2Ticket.id) ? "resolved" : "open" }],
          readyIds: resolved.has(depth2Ticket.id) ? [] : [depth2Ticket.id],
          blockedIds: [],
          resolvedIds: [...resolved],
          needsHumanIds: [],
          hasCycles: false,
        }),
        runReviewPhase: async () => ({
          approved: false,
          postCheckPassed: true,
          summary: "Diff is 214 lines vs 200-line target.",
          findings: [{ id: "diff-214", summary: "214 lines exceeds 200 target", seenCount: 1 }],
          diffSizeOnly: true,
        }),
        runStrategistTriage: async () => ({
          // Even if Strategist attempts autonomous_safe split at depth 2, workflow MUST NOT call runSplitPhase!
          classification: "tactical",
          mode: "autonomous_safe",
          recommendedAction: "split",
          rationale: "Needs split",
          creativeSteps: [],
        }),
        runSplitPhase: async () => {
          splitCalls += 1;
          return { decomposed: false, summary: "Split depth exceeded" };
        },
        mergeAndVerifyBatch: async ({ tickets }) => {
          for (const t of tickets) resolved.add(t.id);
          return { shippedIds: tickets.map((t) => t.id), blockedIds: [], rolledBack: false, hostOnlyFailure: false };
        },
        notifyOperator: async () => {
          operatorNotified = true;
        },
      },
      async () => {
        const goalHandle = await testEnv.client.workflow.start(goalWorkflow, {
          taskQueue: SHARED_TASK_QUEUE,
          workflowId: "goal-pr56-1",
          args: [{ goalId: "goal-pr56-1", imageName: "img", maxConcurrency: 1, maxWaves: 3 }],
        });

        // Wait for child to pause AND project awaiting_human into the parent goal query!
        let goalState = await goalHandle.query(getGoalStateQuery);
        for (let i = 0; i < 150 && (!operatorNotified || goalState.outcome !== "awaiting_human"); i++) {
          await new Promise((r) => setTimeout(r, 20));
          goalState = await goalHandle.query(getGoalStateQuery);
        }
        await new Promise((r) => setTimeout(r, 80));
        assert.equal(goalState.outcome, "awaiting_human");
        assert.deepEqual(goalState.activeSliceIds, []);
        assert.deepEqual(goalState.awaitingHumanIds, ["refactor/01"]);
        assert.equal(splitCalls, 0); // Doomed split activity was NEVER dispatched!

        // Approve the paused child -> parent transitions back to running and completes goal!
        const childHandle = testEnv.client.workflow.getHandle("goal-pr56-1-w1-refactor-01");
        await childHandle.signal(humanDecisionSignal, {
          action: "approve_diff_exception",
          approvedSha: "cand222",
        });
        return goalHandle.result();
      },
    );

    assert.equal(finalGoal.outcome, "goal_complete");
    assert.deepEqual(finalGoal.resolvedIds, ["refactor/01"]);
    assert.equal(splitCalls, 0);
  });

  test("PR #65: promote_prototype signal resets evidence, runs fresh Verifier -> PoW -> Reviewer, and ignores duplicate signals", async () => {
    let verifyCalls = 0;
    let powCalls = 0;
    let reviewCalls = 0;
    let mergedSha: string | null = null;
    let currentSha = "old-cand-111";
    let operatorNotified = false;

    const result = await withTestActivities(
      "slice-pr65-1",
      {
        reconcileSliceGit: async () => ({ baseSha: "base000", candidateSha: currentSha, hasUncommittedEdits: false }),
        runVerifyPhase: async () => {
          verifyCalls += 1;
          return { passed: true, tamperBlocked: false, output: "ALL CHECKS PASSED.", candidateSha: currentSha };
        },
        runPowPhase: async () => {
          powCalls += 1;
          return { status: "available", summary: "PoW passed", evidenceText: `PoW evidence for ${currentSha}` };
        },
        runReviewPhase: async () => {
          reviewCalls += 1;
          if (currentSha === "old-cand-111") {
            return {
              approved: false,
              postCheckPassed: true,
              summary: "Stuck on old candidate",
              findings: [{ id: "stuck-1", summary: "Old architecture dead end", seenCount: 1 }],
              diffSizeOnly: false,
            };
          }
          return {
            approved: true,
            postCheckPassed: true,
            summary: "Promoted prototype approved cleanly",
            findings: [],
            diffSizeOnly: false,
          };
        },
        runFixPhase: async () => ({
          ok: true,
          decomposed: false,
          candidateSha: currentSha,
          savedCommitOnToolCap: false,
          softDiffWarning: null,
        }),
        runStrategistTriage: async () => ({
          classification: "strategic",
          mode: "creative_requires_approval",
          recommendedAction: "custom_proposal",
          rationale: "Suggest running [P] prototype to explore alternative architecture.",
          creativeSteps: ["Run prototype"],
        }),
        mergeAndVerifyBatch: async ({ tickets }) => {
          mergedSha = currentSha;
          return { shippedIds: tickets.map((t) => t.id), blockedIds: [], rolledBack: false, hostOnlyFailure: false };
        },
        notifyOperator: async () => {
          operatorNotified = true;
        },
      },
      async () => {
        const handle = await testEnv.client.workflow.start(sliceWorkflow, {
          taskQueue: SHARED_TASK_QUEUE,
          workflowId: "slice-pr65-1",
          args: [{ ticket: TICKET_1, imageName: "img", lineageBudget: 2 }],
        });

        // Wait until slice pauses for human decision after old candidate hits review limit
        let state = await handle.query(getSliceStateQuery);
        for (let i = 0; i < 150 && (!operatorNotified || state.phase !== "paused_for_human"); i++) {
          await new Promise((r) => setTimeout(r, 20));
          state = await handle.query(getSliceStateQuery);
        }
        await new Promise((r) => setTimeout(r, 80));
        assert.equal(state.phase, "paused_for_human");
        const verifyBefore = verifyCalls;
        const powBefore = powCalls;

        // Promote staged prototype candidate + send duplicate signal to prove idempotency
        currentSha = "proto-staged-999";
        const handoff = {
          handoffKey: "feat/01@proto999->base000",
          sourceBranch: "prototype/feat-01-a",
          sourceSha: "proto999aaaa",
          stagedCandidateSha: "proto-staged-999",
        };
        await handle.signal(humanDecisionSignal, { action: "promote_prototype", prototypeHandoff: handoff });
        await handle.signal(humanDecisionSignal, { action: "promote_prototype", prototypeHandoff: handoff });

        const finalSlice = await handle.result();
        assert.ok(verifyCalls > verifyBefore, "Promoted candidate MUST run fresh Verifier");
        assert.ok(powCalls > powBefore, "Promoted candidate MUST run fresh Proof of Work");
        return finalSlice;
      },
    );

    assert.equal(result.outcome, "ready_to_merge");
    assert.equal(result.candidateSha, "proto-staged-999");
    assert.equal(reviewCalls >= 3, true);
    assert.equal(mergedSha, null); // standalone sliceWorkflow hands ready_to_merge back to parent goalWorkflow
  });

  test("Parallel PoW + Independent Reviewer run concurrently and PoW defects block merge even if Reviewer approves", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    let fixCalls = 0;
    let powRound = 0;
    let currentSha = "cand-v1";

    const result = await withTestActivities(
      "slice-parallel-pow-1",
      {
        reconcileSliceGit: async () => ({ baseSha: "base000", candidateSha: currentSha, hasUncommittedEdits: false }),
        runVerifyPhase: async () => ({
          passed: true,
          tamperBlocked: false,
          candidateSha: currentSha,
          verifySummary: `check.py PASSED on ${currentSha} | 17 tests passed | coverage 100.00%`,
          adversarialScanReport: "=== Deterministic Adversarial Scan ===\n[PASS] gitleaks: clean",
        }),
        runPowPhase: async () => {
          powRound += 1;
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise((r) => setTimeout(r, 80));
          inFlight -= 1;
          if (powRound === 1) {
            return {
              status: "available",
              summary: "Edge-case crash found",
              evidenceText: "PoW failed on empty payload",
              defectFound: true,
              failingEvidence: ["Empty payload raises ValueError instead of fail-closed"],
            };
          }
          return { status: "available", summary: "All probes verified", evidenceText: "ok", defectFound: false };
        },
        runReviewPhase: async ({ verifySummary, adversarialScanReport }) => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          assert.match(verifySummary ?? "", /check\.py PASSED on cand-v/u);
          assert.match(adversarialScanReport ?? "", /Deterministic Adversarial Scan/u);
          await new Promise((r) => setTimeout(r, 80));
          inFlight -= 1;
          return {
            approved: true,
            postCheckPassed: true,
            summary: "Looks clean",
            findings: [],
            diffSizeOnly: false,
          };
        },
        runFixPhase: async ({ details }) => {
          fixCalls += 1;
          assert.match(details, /\[PoW\] Empty payload raises ValueError/u);
          currentSha = "cand-v2";
          return { ok: true, decomposed: false, candidateSha: currentSha, savedCommitOnToolCap: false, softDiffWarning: null };
        },
      },
      () =>
        testEnv.client.workflow.execute(sliceWorkflow, {
          taskQueue: SHARED_TASK_QUEUE,
          workflowId: "slice-parallel-pow-1",
          args: [{ ticket: TICKET_1, imageName: "img", lineageBudget: 2 }],
        }),
    );

    assert.equal(maxInFlight, 2, "PoW and Reviewer MUST execute concurrently in isolated worktrees");
    assert.equal(fixCalls, 1, "PoW defect MUST block merge and trigger Fixer even when Reviewer approved");
    assert.equal(result.outcome, "ready_to_merge");
    assert.equal(result.candidateSha, "cand-v2");
  });

  test("F7: goalWorkflow forwards verifiedHeadSha to runFinalGoalGate and clears it on merge rollback", async () => {
    // 1. Clean merge forwards verifiedHeadSha
    let resolved = false;
    let forwardedParam: { readonly verifiedHeadSha?: string | null } | undefined;
    const res1 = await withTestActivities(
      "goal-f7-forward",
      {
        loadTrackerGraph: async () => ({
          tickets: [{ ...TICKET_1, status: resolved ? "resolved" : "open" }],
          readyIds: resolved ? [] : [TICKET_1.id],
          blockedIds: [],
          resolvedIds: resolved ? [TICKET_1.id] : [],
          needsHumanIds: [],
          hasCycles: false,
        }),
        mergeAndVerifyBatch: async ({ tickets }) => {
          resolved = true;
          return {
            shippedIds: tickets.map((t) => t.id),
            blockedIds: [],
            rolledBack: false,
            hostOnlyFailure: false,
            verifiedHeadSha: "sha-verified-wave1",
          };
        },
        runFinalGoalGate: async (params) => {
          forwardedParam = params;
          return { passed: true, summary: "Deduped" };
        },
      },
      () =>
        testEnv.client.workflow.execute(goalWorkflow, {
          taskQueue: SHARED_TASK_QUEUE,
          workflowId: "goal-f7-forward",
          args: [{ goalId: "goal-f7-forward", imageName: "img", maxConcurrency: 1, maxWaves: 3 }],
        }),
    );
    assert.equal(res1.outcome, "goal_complete");
    assert.deepEqual(forwardedParam, { verifiedHeadSha: "sha-verified-wave1" });

    // 2. Rollback in Wave 2 clears prior verifiedHeadSha so Wave 3 completion runs final gate without SHA
    let waveIdx = 0;
    let t2Resolved = false;
    let clearedParam: { readonly verifiedHeadSha?: string | null } | undefined = { verifiedHeadSha: "sentinel" };
    const res2 = await withTestActivities(
      "goal-f7-clear",
      {
        loadTrackerGraph: async () => {
          waveIdx += 1;
          if (waveIdx === 1) {
            return {
              tickets: [TICKET_1, TICKET_2],
              readyIds: [TICKET_1.id],
              blockedIds: [TICKET_2.id],
              resolvedIds: [],
              needsHumanIds: [],
              hasCycles: false,
            };
          }
          if (waveIdx === 2) {
            return {
              tickets: [{ ...TICKET_1, status: "resolved" }, TICKET_2],
              readyIds: [TICKET_2.id],
              blockedIds: [],
              resolvedIds: [TICKET_1.id],
              needsHumanIds: [],
              hasCycles: false,
            };
          }
          return {
            tickets: [
              { ...TICKET_1, status: "resolved" },
              { ...TICKET_2, status: t2Resolved ? "resolved" : "open" },
            ],
            readyIds: t2Resolved ? [] : [TICKET_2.id],
            blockedIds: [],
            resolvedIds: t2Resolved ? [TICKET_1.id, TICKET_2.id] : [TICKET_1.id],
            needsHumanIds: [],
            hasCycles: false,
          };
        },
        mergeAndVerifyBatch: async ({ tickets, wave }) => {
          if (wave === 1) {
            return {
              shippedIds: tickets.map((t) => t.id),
              blockedIds: [],
              rolledBack: false,
              hostOnlyFailure: false,
              verifiedHeadSha: "sha-wave1",
            };
          }
          t2Resolved = true;
          return {
            shippedIds: [],
            blockedIds: tickets.map((t) => t.id),
            rolledBack: true,
            hostOnlyFailure: true,
            failureDetails: "Rollback clears verifiedHeadSha",
          };
        },
        runFinalGoalGate: async (params) => {
          clearedParam = params;
          return { passed: true, summary: "Re-verified" };
        },
      },
      () =>
        testEnv.client.workflow.execute(goalWorkflow, {
          taskQueue: SHARED_TASK_QUEUE,
          workflowId: "goal-f7-clear",
          args: [{ goalId: "goal-f7-clear", imageName: "img", maxConcurrency: 1, maxWaves: 4 }],
        }),
    );
    assert.equal(res2.outcome, "goal_complete");
    assert.equal(clearedParam, undefined);
  });
});

test("F7: runFinalGoalGate deduplicates only on clean HEAD matching verifiedHeadSha", async () => {
  const activities = createSandcastleActivities();
  const repoDir = mkdtempSync(path.join(os.tmpdir(), "sandcastle-final-gate-"));
  const origCwd = process.cwd();
  try {
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "pipe" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir, stdio: "pipe" });
    execFileSync("git", ["config", "user.name", "Test Bot"], { cwd: repoDir, stdio: "pipe" });
    writeFileSync(path.join(repoDir, "app.py"), "X = 1\n", "utf8");
    execFileSync("git", ["add", "app.py"], { cwd: repoDir, stdio: "pipe" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "pipe" });
    const headSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();

    process.chdir(repoDir);
    const deduped = await activities.runFinalGoalGate({ verifiedHeadSha: headSha });
    assert.equal(deduped.passed, true);
    assert.match(deduped.summary, /deduplicated/u);

    // Dirty tree -> must NOT deduplicate (attempts scripts/check.py which is absent in temp repo -> fails)
    writeFileSync(path.join(repoDir, "dirty.tmp"), "dirty\n", "utf8");
    const dirtyRes = await activities.runFinalGoalGate({ verifiedHeadSha: headSha });
    assert.equal(dirtyRes.passed, false);
    rmSync(path.join(repoDir, "dirty.tmp"));

    // Mismatched SHA -> must NOT deduplicate
    const mismatchRes = await activities.runFinalGoalGate({ verifiedHeadSha: "deadbeef0000" });
    assert.equal(mismatchRes.passed, false);

    // Undefined param -> must NOT deduplicate
    const noParamRes = await activities.runFinalGoalGate();
    assert.equal(noParamRes.passed, false);
  } finally {
    process.chdir(origCwd);
    rmSync(repoDir, { recursive: true, force: true });
  }
});
