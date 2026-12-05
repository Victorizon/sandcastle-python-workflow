/**
 * Shared pure-TypeScript types and constants for Temporal orchestration of Sandcastle.
 *
 * Strictly zero Node core imports so both deterministic Temporal workflows
 * (`temporal-workflows.ts`) and host activities/CLI can share the exact contract.
 */

export const TEMPORAL_TASK_QUEUE = "sandcastle-factory";

export type GoalOutcome =
  | "running"
  | "goal_complete"
  | "blocked_by_dependency"
  | "awaiting_human"
  | "resumable_pause"
  | "operator_stop";

export type SlicePhase =
  | "reconcile"
  | "implement"
  | "verify"
  | "pow"
  | "review"
  | "fix"
  | "split"
  | "paused_for_human"
  | "ready_to_merge"
  | "merged"
  | "decomposed"
  | "skipped"
  | "aborted";

export type HumanDecisionAction =
  | "approve_as_is"
  | "approve_diff_exception"
  | "retry_with_hint"
  | "promote_prototype"
  | "split"
  | "skip"
  | "abort";

export interface PrototypeHandoffSignal {
  readonly handoffKey: string;
  readonly sourceBranch: string;
  readonly sourceSha: string;
  readonly stagedCandidateSha: string;
  readonly backupRef?: string | null;
  readonly reportPath?: string;
  readonly receiptPath?: string;
}

export interface HumanDecision {
  readonly action: HumanDecisionAction;
  readonly hint?: string;
  readonly approvedSha?: string;
  readonly prototypeHandoff?: PrototypeHandoffSignal;
}

export interface FindingRecord {
  readonly id: string;
  readonly summary: string;
  readonly repro?: string;
  readonly seenCount: number;
  readonly scopeBasis?: "req_cited" | "invariant_cited" | "unspec_edge_case";
  readonly reqId?: string;
}

export interface RuntimeSignature {
  readonly hostPython: string;
  readonly dockerPython: string;
}

export interface DecisionOption {
  readonly label: string;
  readonly tradeOff: string;
  readonly signalAction: HumanDecisionAction;
  readonly hint?: string;
}

export interface DecisionNarrative {
  readonly mainGoal: string;
  readonly journeyProgress: string;
  readonly plainEnglishProblem: string;
  readonly options: readonly DecisionOption[];
}

export interface StrategistProposal {
  readonly classification: "tactical" | "strategic";
  readonly mode: "autonomous_safe" | "creative_requires_approval";
  readonly recommendedAction:
    | "retry_with_repro"
    | "split"
    | "approve_diff_exception"
    | "approve_as_is"
    | "custom_proposal";
  readonly rationale: string;
  readonly reproOrHint?: string;
  readonly creativeSteps: readonly string[];
  readonly narrative?: DecisionNarrative;
  readonly briefPath?: string | null;
}

export interface TrackerTicketSnapshot {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly blockedBy: readonly string[];
  readonly splitDepth: number;
  readonly branch: string;
}

export interface TrackerGraphSnapshot {
  readonly tickets: readonly TrackerTicketSnapshot[];
  readonly readyIds: readonly string[];
  readonly blockedIds: readonly string[];
  readonly resolvedIds: readonly string[];
  readonly needsHumanIds: readonly string[];
  readonly hasCycles: boolean;
}

export interface GitReconcileResult {
  readonly baseSha: string;
  readonly candidateSha: string | null;
  readonly hasUncommittedEdits: boolean;
  readonly strategicReasons?: readonly string[];
  readonly oversizedReasons?: readonly string[];
}

export interface BuilderPhaseResult {
  readonly ok: boolean;
  readonly decomposed: boolean;
  readonly candidateSha: string | null;
  readonly savedCommitOnToolCap: boolean;
  readonly softDiffWarning: string | null;
  readonly diffSizeOnly?: {
    readonly rawLines: number;
    readonly weightedLines: number;
    readonly files: number;
    readonly policyLimit: number;
  };
  readonly failureReason?: string;
}

export interface VerifyPhaseResult {
  readonly passed: boolean;
  readonly tamperBlocked: boolean;
  readonly candidateSha: string | null;
  readonly verifySummary?: string;
  readonly adversarialScanReport?: string;
  readonly failureDetails?: string;
}

export interface PowPhaseResult {
  readonly status: "available" | "unavailable";
  readonly summary: string;
  readonly evidenceText: string;
  readonly defectFound?: boolean;
  readonly failingEvidence?: readonly string[];
}

export interface ReviewPhaseResult {
  readonly approved: boolean;
  readonly postCheckPassed: boolean;
  readonly summary: string;
  readonly findings: readonly FindingRecord[];
  readonly diffSizeOnly: boolean;
}

export interface MergeBatchResult {
  readonly shippedIds: readonly string[];
  readonly blockedIds: readonly string[];
  readonly rolledBack: boolean;
  readonly hostOnlyFailure: boolean;
  readonly verifiedHeadSha?: string;
  readonly failureDetails?: string;
  readonly runtimeSignature?: RuntimeSignature;
}

export interface SlicePhaseEvent {
  readonly childWorkflowId: string;
  readonly ticketId: string;
  readonly seq: number;
  readonly phase: SlicePhase;
  readonly pendingDecisionReason?: string | null;
  readonly briefPath?: string | null;
}

export interface SliceWorkflowInput {
  readonly ticket: TrackerTicketSnapshot;
  readonly imageName: string;
  readonly lineageBudget: number;
  readonly parentWorkflowId?: string;
  readonly initialBaseSha?: string;
  readonly initialVerifiedSha?: string | null;
  readonly initialFindings?: readonly FindingRecord[];
  readonly initialHint?: string;
}

export interface SliceWorkflowResult {
  readonly ticketId: string;
  readonly branch: string;
  readonly candidateSha: string | null;
  readonly outcome: "ready_to_merge" | "decomposed" | "skipped" | "needs_human" | "aborted";
  readonly summary: string;
  readonly openFindings: readonly FindingRecord[];
}

export interface SliceStateSnapshot {
  readonly ticketId: string;
  readonly title: string;
  readonly branch: string;
  readonly phase: SlicePhase;
  readonly baseSha: string | null;
  readonly candidateSha: string | null;
  readonly verifiedSha: string | null;
  readonly powStatus: "pending" | "available" | "unavailable";
  readonly reviewRoundsUsed: number;
  readonly lineageBudgetRemaining: number;
  readonly openFindings: readonly FindingRecord[];
  readonly softDiffWarning: string | null;
  readonly pendingDecisionReason: string | null;
  readonly strategistProposal: StrategistProposal | null;
  readonly lastSummary: string;
}

export interface GoalWorkflowInput {
  readonly goalId: string;
  readonly imageName: string;
  readonly maxConcurrency: number;
  readonly maxWaves: number;
  readonly lineageBudget?: number;
}

export interface GoalStateSnapshot {
  readonly goalId: string;
  readonly outcome: GoalOutcome;
  readonly wave: number;
  readonly paused: boolean;
  readonly totalTickets: number;
  readonly resolvedIds: readonly string[];
  readonly activeSliceIds: readonly string[];
  readonly blockedIds: readonly string[];
  readonly awaitingHumanIds: readonly string[];
  readonly lastHostFailure: {
    readonly details: string;
    readonly runtimeSignature?: RuntimeSignature;
  } | null;
  readonly summary: string;
}

export interface SandcastleActivities {
  loadTrackerGraph(): Promise<TrackerGraphSnapshot>;
  reconcileSliceGit(branch: string, ticketId?: string): Promise<GitReconcileResult>;
  runBuilderPhase(params: {
    ticket: TrackerTicketSnapshot;
    imageName: string;
    hint?: string;
    findings?: readonly FindingRecord[];
  }): Promise<BuilderPhaseResult>;
  runVerifyPhase(params: {
    ticket: TrackerTicketSnapshot;
    imageName: string;
  }): Promise<VerifyPhaseResult>;
  runPowPhase(params: {
    ticket: TrackerTicketSnapshot;
    imageName: string;
  }): Promise<PowPhaseResult>;
  runReviewPhase(params: {
    ticket: TrackerTicketSnapshot;
    imageName: string;
    round: number;
    powEvidence: string;
    softDiffWarning: string | null;
    verifySummary?: string;
    adversarialScanReport?: string;
  }): Promise<ReviewPhaseResult>;
  runFixPhase(params: {
    ticket: TrackerTicketSnapshot;
    imageName: string;
    source: string;
    details: string;
  }): Promise<BuilderPhaseResult>;
  runSplitPhase(params: {
    ticket: TrackerTicketSnapshot;
    imageName: string;
    reason: string;
  }): Promise<{ decomposed: boolean; summary: string }>;
  mergeAndVerifyBatch(params: {
    tickets: readonly TrackerTicketSnapshot[];
    imageName: string;
    wave: number;
  }): Promise<MergeBatchResult>;
  runFinalGoalGate(params?: {
    readonly verifiedHeadSha?: string | null;
  }): Promise<{ passed: boolean; summary: string }>;
  recordHostFailureHandoff(params: {
    ticketIds: readonly string[];
    details: string;
    runtimeSignature?: RuntimeSignature;
  }): Promise<void>;
  runStrategistTriage(params: {
    ticket: TrackerTicketSnapshot;
    imageName: string;
    candidateSha: string | null;
    reason: string;
    openFindings: readonly FindingRecord[];
    budgetRemaining: number;
  }): Promise<StrategistProposal>;
  notifyOperator(params: {
    level: "decision_needed" | "complete" | "blocked" | "paused";
    title: string;
    summary: string;
    sliceId?: string;
    workflowId?: string;
    briefPath?: string | null;
    nextAction?: string;
  }): Promise<void>;
}

export interface RawTrackerTicket {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly blocked_by?: readonly string[];
  readonly split_depth?: number;
}

/**
 * Normalizes raw `local_tracker.py list --json` output into a `TrackerGraphSnapshot`.
 * Treats canonical `ready-for-agent` (plus legacy `open` / `in-progress`) as eligible when unblocked.
 */
export function buildTrackerGraphSnapshot(parsed: readonly RawTrackerTicket[]): TrackerGraphSnapshot {
  const tickets: TrackerTicketSnapshot[] = parsed.map((t) => ({
    id: t.id,
    title: t.title,
    status: t.status,
    blockedBy: [...(t.blocked_by ?? [])],
    splitDepth: t.split_depth ?? 0,
    branch: `sandcastle/${t.id.toLowerCase().replaceAll(/[^a-z0-9/_-]+/gu, "-")}`,
  }));

  const doneStatuses = new Set(["resolved", "wontfix", "split"]);
  const eligibleStatuses = new Set(["ready-for-agent", "open", "in-progress"]);
  const byId = new Map(tickets.map((t) => [t.id, t]));
  const readyIds: string[] = [];
  const blockedIds: string[] = [];
  const resolvedIds: string[] = [];
  const needsHumanIds: string[] = [];

  for (const t of tickets) {
    if (doneStatuses.has(t.status)) {
      if (t.status === "resolved") resolvedIds.push(t.id);
      continue;
    }
    if (t.status === "ready-for-human") {
      needsHumanIds.push(t.id);
      continue;
    }
    const hasOpenBlocker = t.blockedBy.some((dep) => {
      const target = byId.get(dep);
      return !target || !doneStatuses.has(target.status);
    });
    if (hasOpenBlocker) {
      blockedIds.push(t.id);
    } else if (eligibleStatuses.has(t.status)) {
      readyIds.push(t.id);
    }
  }

  return {
    tickets,
    readyIds,
    blockedIds,
    resolvedIds,
    needsHumanIds,
    hasCycles: blockedIds.length > 0 && readyIds.length === 0 && needsHumanIds.length === 0,
  };
}

export function mergeFindings(
  existing: readonly FindingRecord[],
  incoming: readonly FindingRecord[],
): FindingRecord[] {
  const byId = new Map<string, FindingRecord>(existing.map((f) => [f.id, f]));
  return incoming.map((f) => {
    const prev = byId.get(f.id);
    return {
      id: f.id,
      summary: f.summary,
      repro: f.repro ?? prev?.repro,
      seenCount: (prev?.seenCount ?? 0) + 1,
      ...(f.scopeBasis ?? prev?.scopeBasis ? { scopeBasis: f.scopeBasis ?? prev?.scopeBasis } : {}),
      ...(f.reqId ?? prev?.reqId ? { reqId: f.reqId ?? prev?.reqId } : {}),
    };
  });
}

export function hasFindingProgress(
  prev: readonly FindingRecord[],
  curr: readonly FindingRecord[],
): boolean {
  if (prev.length === 0 || curr.length === 0) return false;
  const prevIds = new Set(prev.map((f) => f.id));
  const currIds = new Set(curr.map((f) => f.id));
  if (currIds.size < prevIds.size) return true;
  for (const id of prevIds) {
    if (!currIds.has(id)) return true;
  }
  return false;
}

const DIFF_SIZE_FINDING_RE =
  /\b(diff[- ]?size|diff (is|exceeds?|at) \d+|exceeds? (the )?(\d+[- ]?line|under-\d+|diff|size)|over[- ]?budget diff|too (large|big) (diff|slice)|under-\d+[- ]?(line|changed|diff)?\s*(target|limit|cap|budget)|changed \d+ lines?\b.*\b(limit|target|cap|budget)|\d+[- ]?lines?\b.*\b(exceeds?|target|limit|cap|budget))\b/iu;

export function extractTicketLineBudget(ticketMarkdown: string, fallback = 400): number {
  const m =
    /(?:under[- ]?|<=?\s*|fewer than\s+|max(?:imum)?\s+)(\d+)\s*(?:changed\s+|weighted\s+|diff\s+)?lines?\b/iu.exec(
      ticketMarkdown,
    );
  if (!m?.[1]) return fallback;
  const parsed = Number.parseInt(m[1], 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function isDiffSizeOnlyVerdict(params: {
  readonly findings: readonly FindingRecord[];
  readonly postCheckPassed: boolean;
  readonly measuredRawLines: number;
  readonly measuredWeightedLines: number;
  readonly lineBudget: number;
}): boolean {
  const { findings, postCheckPassed, measuredRawLines, measuredWeightedLines, lineBudget } = params;
  if (!postCheckPassed || findings.length !== 1) return false;
  if (measuredRawLines <= lineBudget && measuredWeightedLines <= lineBudget) return false;
  return DIFF_SIZE_FINDING_RE.test(findings[0]!.summary);
}

export function buildPowFindings(powRes: PowPhaseResult | null, round: number): FindingRecord[] {
  if (!powRes?.defectFound) return [];
  const evidence = powRes.failingEvidence?.length ? powRes.failingEvidence : [powRes.summary];
  return evidence.map((e, i) => ({ id: `pow-${round}-${i + 1}`, summary: `[PoW] ${e}`, seenCount: 1 }));
}
