/**
 * Deterministic Temporal Workflows for Sandcastle (`goalWorkflow` + `sliceWorkflow`).
 *
 * Strictly zero Node core imports — all I/O happens inside Activities.
 * Parent `goalWorkflow` owns the full dependency work tree and serializes merges;
 * child `sliceWorkflow` owns per-slice checkpoints, SHA invalidation, tool-cap commit
 * salvage, cross-run finding budgets, and Human-in-the-Loop Signals.
 */

import {
  ParentClosePolicy,
  condition,
  defineQuery,
  defineSignal,
  executeChild,
  getExternalWorkflowHandle,
  proxyActivities,
  setHandler,
  workflowInfo,
} from "@temporalio/workflow";
import {
  type FindingRecord,
  type GoalStateSnapshot,
  type GoalWorkflowInput,
  type HumanDecision,
  type SandcastleActivities,
  type SlicePhase,
  type SlicePhaseEvent,
  type SliceStateSnapshot,
  type SliceWorkflowInput,
  type SliceWorkflowResult,
  type StrategistProposal,
  type TrackerTicketSnapshot,
  buildPowFindings,
  hasFindingProgress,
  mergeFindings,
} from "./temporal-types.js";

export const humanDecisionSignal = defineSignal<[HumanDecision]>("humanDecision");
export const slicePhaseChangedSignal = defineSignal<[SlicePhaseEvent]>("slicePhaseChanged");
export const pauseGoalSignal = defineSignal("pauseGoal");
export const resumeGoalSignal = defineSignal("resumeGoal");

export const getGoalStateQuery = defineQuery<GoalStateSnapshot>("getGoalState");
export const getSliceStateQuery = defineQuery<SliceStateSnapshot>("getSliceState");

const activities = proxyActivities<SandcastleActivities>({
  startToCloseTimeout: "30 minutes",
  heartbeatTimeout: "5 minutes",
  retry: {
    maximumAttempts: 2,
    initialInterval: "10 seconds",
    backoffCoefficient: 2,
    nonRetryableErrorTypes: ["DriftDetectedError", "TamperBlockedError"],
  },
});

export async function sliceWorkflow(input: SliceWorkflowInput): Promise<SliceWorkflowResult> {
  const { ticket, imageName } = input;
  let pendingDecision: HumanDecision | null = null;
  let openFindings: FindingRecord[] = [...(input.initialFindings ?? [])];
  let budgetRemaining = Math.max(1, input.lineageBudget);
  let baseSha: string | null = input.initialBaseSha ?? null;
  let candidateSha: string | null = null;
  let verifiedSha: string | null = input.initialVerifiedSha ?? null;
  let verifyReport: { summary: string; scan: string } | null = null;
  let powStatus: "pending" | "available" | "unavailable" = "pending";
  let powEvidence = "";
  let softDiffWarning: string | null = null;
  let pendingDecisionReason: string | null = null;
  let strategistProposal: StrategistProposal | null = null;
  let reviewRoundsUsed = 0;
  let phaseSeq = 0;
  let appliedHandoffKey: string | null = null;
  let phase: SliceStateSnapshot["phase"] = "reconcile";
  let lastSummary = `Starting slice ${ticket.id}`;

  const notifyParentPhase = async (nextPhase: SlicePhase, reason?: string | null, briefPath?: string | null): Promise<void> => {
    if (!input.parentWorkflowId) return;
    phaseSeq += 1;
    try {
      await getExternalWorkflowHandle(input.parentWorkflowId).signal(slicePhaseChangedSignal, {
        childWorkflowId: workflowInfo().workflowId, ticketId: ticket.id, seq: phaseSeq,
        phase: nextPhase, pendingDecisionReason: reason, briefPath,
      });
    } catch { /* Parent may have closed or not exist in standalone tests */ }
  };

  const finish = (
    outcome: SliceWorkflowResult["outcome"], summary: string,
    sha: string | null = candidateSha, findings: readonly FindingRecord[] = openFindings,
  ): SliceWorkflowResult => ({ ticketId: ticket.id, branch: ticket.branch, candidateSha: sha, outcome, summary, openFindings: findings });

  setHandler(humanDecisionSignal, (decision) => {
    if (decision.action === "promote_prototype" && decision.prototypeHandoff?.handoffKey === appliedHandoffKey) return;
    pendingDecision = decision;
  });
  setHandler(getSliceStateQuery, () => ({
    ticketId: ticket.id, title: ticket.title, branch: ticket.branch, phase,
    baseSha, candidateSha, verifiedSha, powStatus, reviewRoundsUsed,
    lineageBudgetRemaining: budgetRemaining, openFindings, softDiffWarning,
    pendingDecisionReason, strategistProposal, lastSummary,
  }));

  // 1. Reconcile Git state & upfront Strategic Router check.
  const gitState = await activities.reconcileSliceGit(ticket.branch, ticket.id);
  if (baseSha && baseSha !== gitState.baseSha) { verifiedSha = null; verifyReport = null; }
  baseSha = gitState.baseSha;
  candidateSha = gitState.candidateSha;
  if (verifiedSha && verifiedSha !== candidateSha) { verifiedSha = null; verifyReport = null; }
  if (!candidateSha && gitState.strategicReasons?.length) {
    const waitRes = await awaitHumanDecision(`Upfront Strategic Router flagged ${ticket.id}: ${gitState.strategicReasons.join("; ")}`);
    if (waitRes) return waitRes;
  }
  if (!candidateSha && ticket.splitDepth === 0 && gitState.oversizedReasons?.length) {
    phase = "split";
    const splitRes = await activities.runSplitPhase({ ticket, imageName, reason: `Pre-flight sizing gate: ${gitState.oversizedReasons.join("; ")}` });
    if (splitRes.decomposed) { phase = "decomposed"; return finish("decomposed", splitRes.summary, null); }
    phase = "paused_for_human"; return finish("needs_human", splitRes.summary, null);
  }

  // 2. Builder phase (skipped when a valid candidate commit already exists on the branch).
  if (!candidateSha) {
    phase = "implement";
    lastSummary = "Running isolated Builder container";
    const buildRes = await activities.runBuilderPhase({
      ticket, imageName, hint: input.initialHint, findings: openFindings,
    });
    if (buildRes.decomposed) {
      phase = "decomposed";
      return finish("decomposed", "Auto-split oversized slice into smaller children.", null);
    }
    candidateSha = buildRes.candidateSha;
    softDiffWarning = buildRes.softDiffWarning;
    if (!buildRes.ok && !(buildRes.savedCommitOnToolCap && candidateSha)) {
      const waitRes = await awaitHumanDecision(buildRes.failureReason ?? "Builder stopped without a verified candidate.");
      if (waitRes) return waitRes;
    }
  }

  // 3. Verify -> PoW -> Review -> Fix / Human-Signal loop
  while (true) {
    if (!candidateSha || verifiedSha !== candidateSha) {
      phase = "verify";
      lastSummary = "Running 6-gate deterministic Verifier";
      let verifyPassed = false;
      for (let attempt = 0; attempt < 3; attempt++) {
        const ver = await activities.runVerifyPhase({ ticket, imageName });
        candidateSha = ver.candidateSha ?? candidateSha;
        if (ver.passed) {
          verifiedSha = candidateSha;
          verifyReport = ver.verifySummary && ver.adversarialScanReport
            ? { summary: ver.verifySummary, scan: ver.adversarialScanReport }
            : null;
          verifyPassed = true;
          break;
        }
        if (ver.tamperBlocked || attempt === 2 || budgetRemaining <= 0) {
          const waitRes = await awaitHumanDecision(
            ver.tamperBlocked
              ? "Blocked by strict test/harness tamper lock."
              : `Deterministic check.py failed: ${ver.failureDetails ?? "see logs"}`,
          );
          if (waitRes) return waitRes;
          break;
        }
        phase = "fix";
        budgetRemaining -= 1;
        const fixRes = await activities.runFixPhase({
          ticket, imageName, source: "python scripts/check.py", details: ver.failureDetails ?? "check.py failed",
        });
        if (fixRes.decomposed) { phase = "decomposed"; return finish("decomposed", "Auto-split during verification Fixer.", null); }
        candidateSha = fixRes.candidateSha ?? candidateSha;
        softDiffWarning = fixRes.softDiffWarning ?? softDiffWarning;
        verifiedSha = null; verifyReport = null;
      }
      if (!verifyPassed) continue;
    }

    phase = "review";
    reviewRoundsUsed += 1;
    lastSummary = `PoW + Fresh Reviewer (round ${reviewRoundsUsed})`;
    const runPow = async () => {
      if (powStatus !== "pending") return null;
      let res = await activities.runPowPhase({ ticket, imageName });
      if (res.status === "unavailable") res = await activities.runPowPhase({ ticket, imageName });
      return res;
    };
    const [powRes, reviewRes] = await Promise.all([
      runPow(),
      activities.runReviewPhase({
        ticket, imageName, round: reviewRoundsUsed,
        powEvidence: powEvidence || "(Running Proof-of-Work in parallel; see PoW verdict gate.)",
        softDiffWarning,
        verifySummary: verifyReport?.summary, adversarialScanReport: verifyReport?.scan,
      }),
    ]);
    if (powRes) { powStatus = powRes.status; powEvidence = powRes.evidenceText; }
    const powFindings = buildPowFindings(powRes, reviewRoundsUsed);
    if (reviewRes.approved && reviewRes.postCheckPassed && powFindings.length === 0) {
      phase = "ready_to_merge"; lastSummary = reviewRes.summary;
      return finish("ready_to_merge", reviewRes.summary, candidateSha, []);
    }

    const prevFindings = openFindings;
    openFindings = mergeFindings(openFindings, [...reviewRes.findings, ...powFindings]);
    const maxRounds = hasFindingProgress(prevFindings, openFindings) ? 3 : 2;
    if ((reviewRes.diffSizeOnly && powFindings.length === 0) || reviewRoundsUsed >= maxRounds || budgetRemaining <= 0) {
      const reason = reviewRes.diffSizeOnly && powFindings.length === 0
        ? `Diff-size-only review stop on ${candidateSha ?? ticket.branch}: ${reviewRes.summary}`
        : `Review limit reached after ${reviewRoundsUsed} round(s): ${openFindings.map((f) => f.summary).join("; ") || reviewRes.summary}`;
      const waitRes = await awaitHumanDecision(reason);
      if (waitRes) return waitRes;
      continue;
    }

    phase = "fix"; budgetRemaining -= 1;
    lastSummary = `Running Fixer for round ${reviewRoundsUsed}`;
    const fixRes = await activities.runFixPhase({
      ticket, imageName, source: `Adversarial Reviewer / PoW (round ${reviewRoundsUsed})`,
      details: openFindings.map((f) => `- ${f.summary}${f.repro ? ` [repro: ${f.repro}]` : ""}`).join("\n"),
    });
    if (fixRes.decomposed) { phase = "decomposed"; return finish("decomposed", "Auto-split during review Fixer.", null); }
    candidateSha = fixRes.candidateSha ?? candidateSha;
    softDiffWarning = fixRes.softDiffWarning ?? softDiffWarning;
    verifiedSha = null; verifyReport = null; powStatus = "pending"; powEvidence = "";
  }

  async function awaitHumanDecision(reason: string): Promise<SliceWorkflowResult | null> {
    const proposal = await activities.runStrategistTriage({
      ticket, imageName, candidateSha, reason, openFindings, budgetRemaining,
    });
    strategistProposal = proposal;
    if (proposal.mode === "autonomous_safe" && budgetRemaining > 0) {
      if (proposal.recommendedAction === "split" && ticket.splitDepth < 2) {
        phase = "split";
        const splitRes = await activities.runSplitPhase({
          ticket, imageName, reason: proposal.reproOrHint ?? proposal.rationale,
        });
        if (splitRes.decomposed) { phase = "decomposed"; return finish("decomposed", splitRes.summary, null); }
      } else if (proposal.recommendedAction === "retry_with_repro") {
        phase = "fix";
        budgetRemaining -= 1;
        const fixRes = await activities.runFixPhase({
          ticket, imageName, source: "Recovery Strategist", details: proposal.reproOrHint ?? proposal.rationale,
        });
        candidateSha = fixRes.candidateSha ?? candidateSha;
        verifiedSha = null; verifyReport = null;
        powStatus = "pending"; powEvidence = "";
        reviewRoundsUsed = Math.max(0, reviewRoundsUsed - 1);
        return null;
      }
    }

    phase = "paused_for_human";
    pendingDecisionReason = `${reason} | Strategist (${proposal.classification}): ${proposal.rationale}`;
    lastSummary = pendingDecisionReason;
    await notifyParentPhase("paused_for_human", pendingDecisionReason, proposal.briefPath);
    await activities.notifyOperator({
      level: "decision_needed",
      title: `${proposal.classification === "strategic" ? "Strategic" : "Human"} decision needed on ${ticket.id}`,
      summary: proposal.narrative?.plainEnglishProblem ?? proposal.rationale,
      sliceId: ticket.id, briefPath: proposal.briefPath,
      nextAction: `Send signal: npm --prefix .sandcastle run temporal:cli -- signal ${workflowInfo().workflowId} --action ${proposal.recommendedAction}`,
    });
    pendingDecision = null;
    await condition(() => pendingDecision !== null);
    const decision = pendingDecision!;
    pendingDecision = null;
    pendingDecisionReason = null;
    strategistProposal = null;
    await notifyParentPhase("fix");

    if (decision.action === "approve_as_is" || decision.action === "approve_diff_exception") {
      if (decision.approvedSha && candidateSha && decision.approvedSha !== candidateSha) {
        return awaitHumanDecision(`Approved SHA ${decision.approvedSha} does not match ${candidateSha}.`);
      }
      phase = "ready_to_merge";
      return finish("ready_to_merge", `Human approved (${decision.action}) on ${candidateSha ?? ticket.branch}.`, candidateSha, []);
    }
    if (decision.action === "split") {
      phase = "split";
      const splitRes = await activities.runSplitPhase({ ticket, imageName, reason: decision.hint ?? reason });
      if (splitRes.decomposed) { phase = "decomposed"; return finish("decomposed", splitRes.summary, null); }
      return awaitHumanDecision(`Split failed: ${splitRes.summary}`);
    }
    if (decision.action === "promote_prototype") {
      const h = decision.prototypeHandoff;
      if (!h?.stagedCandidateSha) return awaitHumanDecision("Missing stagedCandidateSha for promote_prototype.");
      appliedHandoffKey = h.handoffKey;
      candidateSha = h.stagedCandidateSha; verifiedSha = null; verifyReport = null; powStatus = "pending"; powEvidence = "";
      reviewRoundsUsed = 0; openFindings = []; softDiffWarning = null; budgetRemaining = Math.max(budgetRemaining, 2);
      lastSummary = `Promoted prototype ${h.sourceBranch}@${h.sourceSha.slice(0, 12)} -> ${h.stagedCandidateSha.slice(0, 12)}`;
      await notifyParentPhase("verify");
      return null;
    }
    if (decision.action === "retry_with_hint") {
      phase = "fix";
      budgetRemaining = Math.max(budgetRemaining, 1);
      const fixRes = await activities.runFixPhase({ ticket, imageName, source: "Human operator hint", details: decision.hint ?? reason });
      candidateSha = fixRes.candidateSha ?? candidateSha;
      verifiedSha = null; verifyReport = null; powStatus = "pending"; powEvidence = ""; reviewRoundsUsed = Math.max(0, reviewRoundsUsed - 1);
      return null;
    }
    phase = decision.action === "skip" ? "skipped" : "aborted";
    return finish(decision.action === "skip" ? "skipped" : "aborted", `Operator chose ${decision.action}.`);
  }
}

export async function goalWorkflow(input: GoalWorkflowInput): Promise<GoalStateSnapshot> {
  const maxConcurrency = Math.max(1, input.maxConcurrency);
  const maxWaves = Math.max(1, input.maxWaves);
  const lineageBudget = Math.max(2, input.lineageBudget ?? 4);
  let paused = false;
  let wave = 0;
  let waveBatchIds: string[] = [];
  let trackerNeedsHumanIds: string[] = [];
  const childSeq = new Map<string, number>();
  const pausedChildren = new Set<string>();
  let state: GoalStateSnapshot = {
    goalId: input.goalId, outcome: "running", wave: 0, paused: false, totalTickets: 0,
    resolvedIds: [], activeSliceIds: [], blockedIds: [], awaitingHumanIds: [],
    lastHostFailure: null, summary: "Initializing goal workflow...",
  };

  setHandler(pauseGoalSignal, () => { paused = true; state = { ...state, paused: true }; });
  setHandler(resumeGoalSignal, () => { paused = false; state = { ...state, paused: false }; });
  setHandler(slicePhaseChangedSignal, (ev) => {
    if ((childSeq.get(ev.childWorkflowId) ?? 0) >= ev.seq) return;
    childSeq.set(ev.childWorkflowId, ev.seq);
    if (ev.phase === "paused_for_human") pausedChildren.add(ev.ticketId);
    else pausedChildren.delete(ev.ticketId);
    const active = waveBatchIds.filter((id) => !pausedChildren.has(id));
    const awaiting = [...new Set([...trackerNeedsHumanIds, ...pausedChildren])];
    const outcome = active.length === 0 && pausedChildren.size > 0 ? "awaiting_human" : "running";
    state = {
      ...state, outcome, activeSliceIds: active, awaitingHumanIds: awaiting,
      summary: outcome === "awaiting_human"
        ? `Waiting for human approval on: ${[...pausedChildren].join(", ")}`
        : `Wave ${wave}: active (${active.join(", ") || "none"})${pausedChildren.size > 0 ? ` | waiting (${[...pausedChildren].join(", ")})` : ""}`,
    };
  });
  setHandler(getGoalStateQuery, () => state);

  const terminalIgnoredIds = new Set<string>();
  let lastVerifiedHeadSha: string | null = null;
  while (wave < maxWaves) {
    if (paused) {
      state = { ...state, outcome: "resumable_pause", summary: "Paused by operator signal." };
      await condition(() => !paused);
      state = { ...state, outcome: "running", summary: "Resumed by operator signal." };
    }

    const graph = await activities.loadTrackerGraph();
    const byId = new Map<string, TrackerTicketSnapshot>(graph.tickets.map((t) => [t.id, t]));
    const remainingActive = graph.tickets.filter(
      (t) => !["resolved", "wontfix", "split"].includes(t.status) && !terminalIgnoredIds.has(t.id),
    );
    if (remainingActive.length === 0) {
      const finalGate = await activities.runFinalGoalGate(
        lastVerifiedHeadSha ? { verifiedHeadSha: lastVerifiedHeadSha } : undefined,
      );
      state = {
        ...state, outcome: finalGate.passed ? "goal_complete" : "operator_stop",
        totalTickets: graph.tickets.length, resolvedIds: graph.resolvedIds,
        activeSliceIds: [], blockedIds: [], awaitingHumanIds: [],
        summary: finalGate.passed
          ? `Goal complete: all ${graph.resolvedIds.length} deliverable(s) verified and merged.`
          : `All tickets resolved, but final goal gate failed: ${finalGate.summary}`,
      };
      await activities.notifyOperator({
        level: finalGate.passed ? "complete" : "blocked",
        title: finalGate.passed ? `Goal ${input.goalId} complete` : `Goal ${input.goalId} final gate failed`,
        summary: state.summary, workflowId: input.goalId,
      });
      return state;
    }

    const eligibleReadyIds = graph.readyIds.filter((id) => !terminalIgnoredIds.has(id));
    if (eligibleReadyIds.length === 0) {
      const outcome = graph.needsHumanIds.length > 0 ? "awaiting_human" : "blocked_by_dependency";
      state = {
        ...state, outcome, totalTickets: graph.tickets.length, resolvedIds: graph.resolvedIds,
        activeSliceIds: [], blockedIds: graph.blockedIds, awaitingHumanIds: graph.needsHumanIds,
        summary: outcome === "awaiting_human"
          ? `Waiting on human decision for: ${graph.needsHumanIds.join(", ")}`
          : `No eligible tickets (${graph.blockedIds.length} blocked${graph.hasCycles ? ", cycle detected" : ""}).`,
      };
      await activities.notifyOperator({
        level: outcome === "awaiting_human" ? "decision_needed" : "blocked",
        title: `Goal ${input.goalId} stopped (${outcome})`, summary: state.summary, workflowId: input.goalId,
      });
      return state;
    }

    wave += 1;
    const batch = eligibleReadyIds.slice(0, maxConcurrency)
      .map((id) => byId.get(id)).filter((t): t is TrackerTicketSnapshot => t !== undefined);
    waveBatchIds = batch.map((t) => t.id);
    trackerNeedsHumanIds = [...graph.needsHumanIds];
    pausedChildren.clear();
    state = {
      ...state, wave, outcome: "running", totalTickets: graph.tickets.length,
      resolvedIds: graph.resolvedIds, activeSliceIds: waveBatchIds,
      blockedIds: graph.blockedIds, awaitingHumanIds: graph.needsHumanIds,
      summary: `Wave ${wave}: running ${batch.length} slice(s) (${waveBatchIds.join(", ")})`,
    };

    const parentId = workflowInfo().workflowId;
    const results = await Promise.all(
      batch.map((ticket) =>
        executeChild(sliceWorkflow, {
          workflowId: `${input.goalId}-w${wave}-${ticket.id.replaceAll(/[^a-z0-9_-]/giu, "-")}`,
          args: [{ ticket, imageName: input.imageName, lineageBudget, parentWorkflowId: parentId }],
          parentClosePolicy: ParentClosePolicy.ABANDON,
        }),
      ),
    );
    waveBatchIds = [];
    pausedChildren.clear();
    for (const r of results) {
      if (r.outcome === "skipped" || r.outcome === "aborted") terminalIgnoredIds.add(r.ticketId);
    }

    const readyToMerge = results.filter((r) => r.outcome === "ready_to_merge")
      .map((r) => byId.get(r.ticketId)).filter((t): t is TrackerTicketSnapshot => t !== undefined);

    if (readyToMerge.length > 0) {
      const mergeRes = await activities.mergeAndVerifyBatch({ tickets: readyToMerge, imageName: input.imageName, wave });
      lastVerifiedHeadSha = !mergeRes.rolledBack && mergeRes.verifiedHeadSha ? mergeRes.verifiedHeadSha : null;
      if (mergeRes.hostOnlyFailure && mergeRes.blockedIds.length > 0) {
        const details = mergeRes.failureDetails ?? "Host post-merge check failed after Docker review passed.";
        await activities.recordHostFailureHandoff({
          ticketIds: mergeRes.blockedIds, details, runtimeSignature: mergeRes.runtimeSignature,
        });
        state = { ...state, lastHostFailure: { details, runtimeSignature: mergeRes.runtimeSignature } };
      }
    }
  }

  state = {
    ...state, outcome: "resumable_pause", activeSliceIds: [],
    summary: `Reached wave budget (${maxWaves}). Start or resume next run to continue eligible work.`,
  };
  await activities.notifyOperator({
    level: "paused", title: `Goal ${input.goalId} paused at wave ${maxWaves}`, summary: state.summary, workflowId: input.goalId,
  });
  return state;
}
