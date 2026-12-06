/**
 * Deep module owning watched Docker container execution, DriftWatchdog enforcement,
 * 1-shot Decomposer auto-splitting, human escalation, and shared slice schemas.
 */

import { execFileSync } from "node:child_process";
import * as sandcastle from "@ai-hero/sandcastle";
import { Output } from "@ai-hero/sandcastle";
import { z } from "zod";
import { createAgent, createDockerSandbox } from "./agent-factory.js";
import { STOP_REASON_LABELS, type StopReason } from "./dashboard.js";
import { projectLogToMemory, type RunTracer } from "./diagnostics.js";
import { DriftDetectedError, type DriftKind, DriftWatchdog, parseGitNumstat } from "./drift-watchdog.js";
import { notifyOperator } from "./notify-operator.js";
import { commitScratchState } from "./preflight.js";
import { withTransientRetry } from "./resilience.js";
import { findScopeExpandingSubtickets, recordScopeDiscovery } from "./scope-guard.js";

const MAX_IMPLEMENT_ITERATIONS = 4;
const MAX_DEFAULT_AUTO_SPLITS = 1;
const MAX_SIZE_AUTO_SPLITS = 2;

export function getMaxAutoSplits(kind: DriftKind): number {
  return kind === "diff_size_explosion" || kind === "diff_file_explosion"
    ? MAX_SIZE_AUTO_SPLITS
    : MAX_DEFAULT_AUTO_SPLITS;
}

export const PlanSchema = z.object({
  tickets: z.array(
    z.object({
      id: z.string().min(1),
      title: z.string().min(1),
      branch: z.string().regex(/^sandcastle\/[a-z0-9/_-]+$/u),
      splitDepth: z.number().int().min(0).default(0),
    }),
  ),
});

const VerdictSchema = z.object({
  approved: z.boolean(),
  severity: z.enum(["none", "minor", "blocking"]),
  summary: z.string(),
  blockingIssues: z.array(z.string()),
  scopeFindings: z
    .array(
      z.object({
        summary: z.string(),
        scopeBasis: z.enum(["req_cited", "invariant_cited", "unspec_edge_case"]),
        reqId: z.string().optional(),
      }),
    )
    .optional(),
});

export const SplitPlanSchema = z
  .object({
    reason: z.string().min(1),
    subtickets: z
      .array(
        z.object({
          title: z.string().min(1),
          what_to_build: z.string().min(1),
          acceptance_criteria: z.array(z.string().min(1)).min(1),
          blocked_by_indexes: z.array(z.number().int().min(0)).default([]),
          scope_expansion: z.boolean().optional(),
          req_ids: z.array(z.string()).optional(),
        }),
      )
      .min(2)
      .max(3),
  })
  .refine(
    (plan) => plan.subtickets.every((st, idx) => st.blocked_by_indexes.every((dep) => dep < idx)),
    { message: "blocked_by_indexes must reference only strictly earlier subtickets (< idx)" },
  );

export type PlannedTicket = z.infer<typeof PlanSchema>["tickets"][number];

export interface SliceRuntimeContext {
  readonly imageName: string;
  readonly pythonBin: string;
  readonly tracer: RunTracer;
}

export interface EscalationMeta {
  readonly stopReason?: StopReason;
  readonly lastPhase?: string;
  readonly branch?: string;
  readonly savedCheckpoint?: string;
  readonly nextAction?: string;
}

export function getBranchCheckpoint(branch: string): string | undefined {
  try {
    const count = Number(
      execFileSync("git", ["rev-list", "--count", `HEAD..${branch}`], { encoding: "utf8" }).trim(),
    );
    if (count <= 0) return undefined;
    const sha = execFileSync("git", ["rev-parse", "--short", branch], { encoding: "utf8" }).trim();
    return sha ? `${branch}@${sha}` : undefined;
  } catch {
    return undefined;
  }
}

export function escalateTicketToHuman(
  ticketId: string,
  reason: string,
  pythonBin: string,
  meta?: EscalationMeta,
): void {
  const stopReason = meta?.stopReason;
  const stopBadge = stopReason ? STOP_REASON_LABELS[stopReason] : undefined;
  const savedCheckpoint =
    meta?.savedCheckpoint ?? (meta?.branch ? getBranchCheckpoint(meta.branch) : undefined);
  const handoffParts = [
    stopBadge ? `[${stopBadge}]` : null,
    meta?.lastPhase ? `Phase: ${meta.lastPhase}` : null,
    savedCheckpoint ? `Checkpoint: ${savedCheckpoint}` : null,
    reason,
    meta?.nextAction ? `Next action: ${meta.nextAction}` : null,
  ].filter(Boolean);
  const fullReason = handoffParts.join(" | ");

  void notifyOperator({
    level: "decision_needed",
    title: stopBadge ? `Slice ${ticketId} stopped (${stopBadge})` : `Slice ${ticketId} needs human decision`,
    summary: fullReason,
    sliceId: ticketId,
    nextAction: meta?.nextAction,
  });
  try {
    execFileSync(pythonBin, ["scripts/local_tracker.py", "comment", ticketId, "--body", fullReason], {
      stdio: "inherit",
    });
    execFileSync(pythonBin, ["scripts/local_tracker.py", "set-status", ticketId, "ready-for-human"], {
      stdio: "inherit",
    });
    commitScratchState(`chore(factory): escalate ${ticketId} to ready-for-human`);
  } catch (err) {
    console.error(`Failed to mark ${ticketId} ready-for-human:`, err);
  }
}

export function parseVerdict(stdout: string): z.infer<typeof VerdictSchema> | null {
  const xmlMatch = /<verdict>([\s\S]*?)<\/verdict>/u.exec(stdout);
  const fenceMatch = /```verdict\s*\r?\n([\s\S]*?)```/u.exec(stdout);
  const raw = (xmlMatch?.[1] ?? fenceMatch?.[1])?.trim();
  if (!raw) return null;
  const unwrapped = raw.replace(/^```(?:json)?\s*\r?\n/u, "").replace(/\r?\n```$/u, "").trim();
  try {
    const parsed = VerdictSchema.safeParse(JSON.parse(unwrapped));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export async function handleDriftRemediation(
  ticket: PlannedTicket,
  drift: DriftDetectedError,
  partialDiffStat: string,
  cycle: number,
  ctx: SliceRuntimeContext,
): Promise<boolean> {
  const tDecompose = performance.now();
  const maxSplits = getMaxAutoSplits(drift.kind);
  console.warn(`  [DRIFT] ${ticket.id}: ${drift.message}`);

  if (ticket.splitDepth >= maxSplits) {
    escalateTicketToHuman(
      ticket.id,
      `Drift Watchdog stopped ticket (${drift.message}). Already at split depth ${ticket.splitDepth}/${maxSplits}.`,
      ctx.pythonBin,
      {
        stopReason: "watchdog_limit_reached",
        lastPhase: "decompose",
        branch: ticket.branch,
        nextAction: "Split ticket manually or adjust scope before re-running Sandcastle.",
      },
    );
    ctx.tracer.recordSpan({
      cycle,
      sliceId: ticket.id,
      phase: "decompose",
      outcome: "escalated",
      durationMs: performance.now() - tDecompose,
      detail: `max split depth ${maxSplits} reached`,
    });
    return false;
  }

  try {
    const splitRun = await withTransientRetry(
      () =>
        sandcastle.run({
          sandbox: createDockerSandbox(ctx.imageName),
          name: `Splitter ${ticket.id}`,
          agent: createAgent("medium"),
          promptFile: "./.sandcastle/decompose-prompt.md",
          promptArgs: {
            TICKET_ID: ticket.id,
            DRIFT_REASON: drift.message,
            PARTIAL_DIFF_STAT: partialDiffStat || "(no committed diff yet)",
          },
          output: Output.object({ tag: "split", schema: SplitPlanSchema, maxRetries: 0 }),
        }),
      { label: `Splitter ${ticket.id}` },
    );

    const expanding = findScopeExpandingSubtickets(splitRun.output.subtickets);
    for (const title of expanding) {
      recordScopeDiscovery({
        ticketId: ticket.id,
        source: "splitter",
        summary: `Splitter proposed scope-expanding child slice: ${title}`,
      });
    }
    execFileSync(
      ctx.pythonBin,
      ["scripts/local_tracker.py", "split", ticket.id, "--plan-json", "-", "--max-depth", String(maxSplits)],
      {
        input: JSON.stringify(splitRun.output),
        stdio: ["pipe", "inherit", "inherit"],
      },
    );
    commitScratchState(`chore(watchdog): auto-split drifted ticket ${ticket.id}`);
    try {
      execFileSync("git", ["branch", "-D", ticket.branch], { stdio: "ignore" });
    } catch {
      // Branch may not exist yet if drift occurred before first commit
    }

    ctx.tracer.recordSpan({
      cycle,
      sliceId: ticket.id,
      phase: "decompose",
      outcome: "decomposed",
      durationMs: performance.now() - tDecompose,
      detail: `split into ${splitRun.output.subtickets.length} sub-slices`,
    });
    return true;
  } catch (err) {
    escalateTicketToHuman(
      ticket.id,
      `Drift Watchdog fired (${drift.message}) and Splitter failed (${err instanceof Error ? err.message : String(err)}).`,
      ctx.pythonBin,
    );
    ctx.tracer.recordSpan({
      cycle,
      sliceId: ticket.id,
      phase: "decompose",
      outcome: "escalated",
      durationMs: performance.now() - tDecompose,
      detail: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

export function parseHeadAndDirty(stdout: string): { readonly head: string; readonly dirty: string } {
  const [headPart = "", dirtyPart = ""] = stdout.split("__DIRTY__");
  return { head: headPart.trim(), dirty: dirtyPart.trim() };
}

export function shouldStopAfterIteration(params: {
  readonly completionSignal?: string;
  readonly startHead: string;
  readonly postHead: string;
  readonly dirtyStatus: string;
  readonly hasDrift: boolean;
}): boolean {
  if (params.hasDrift) return true;
  if (params.completionSignal !== undefined) return true;
  return Boolean(params.postHead) && params.postHead !== params.startHead && params.dirtyStatus.length === 0;
}

export async function runWatchedContainer(params: {
  readonly ticket: PlannedTicket;
  readonly cycle: number;
  readonly phase: "implement" | "fix";
  readonly name: string;
  readonly promptFile: string;
  readonly promptArgs: Record<string, string>;
  readonly startedAtMs: number;
  readonly logPath: string;
  readonly recordPostMetrics: boolean;
  readonly ctx: SliceRuntimeContext;
}): Promise<{ readonly ok: boolean; readonly decomposed: boolean; readonly softDiffWarning?: string | null }> {
  const tPhase = performance.now();
  await using sandbox = await sandcastle.createSandbox({
    sandbox: createDockerSandbox(params.ctx.imageName),
    branch: params.ticket.branch,
  });
  const watchdog = new DriftWatchdog();
  try {
    const startHead = (await sandbox.exec("git rev-parse HEAD")).stdout.trim();
    let lastCtx: { tokens: number; limit?: number } | undefined;
    let completed = false;
    for (let iter = 1; iter <= MAX_IMPLEMENT_ITERATIONS; iter++) {
      const iterResult = await sandbox.run({
        name: params.name,
        agent: createAgent("medium"),
        promptFile: params.promptFile,
        promptArgs: params.promptArgs,
        maxIterations: 1,
        signal: watchdog.signal,
        logging: {
          type: "file",
          path: params.logPath,
          onAgentStreamEvent: (ev) => {
            watchdog.onEvent(ev);
          },
        },
      });
      lastCtx = iterResult.iterations.at(-1)?.contextWindow ?? lastCtx;
      if (iterResult.completionSignal !== undefined) {
        completed = true;
        break;
      }
      const stateOut = await sandbox.exec(
        "git rev-parse HEAD && printf '\\n__DIRTY__\\n' && git status --porcelain",
      );
      const { head, dirty } = parseHeadAndDirty(stateOut.stdout);
      if (
        shouldStopAfterIteration({
          completionSignal: iterResult.completionSignal,
          startHead,
          postHead: head,
          dirtyStatus: dirty,
          hasDrift: watchdog.drift !== null,
        })
      ) {
        completed = watchdog.drift === null;
        break;
      }
    }

    const numstat = await sandbox.exec("git diff --numstat main..HEAD");
    const { files: diffFiles, lines: diffLines, weightedLines } = parseGitNumstat(numstat.stdout);

    const postMetrics = {
      diffFiles,
      diffLines: weightedLines,
      contextTokens: lastCtx?.tokens,
      contextLimit: lastCtx?.limit,
      completed,
    };
    const postDrift = watchdog.checkPostRun(postMetrics);
    if (postDrift) {
      const stat = await sandbox.exec("git diff --stat main..HEAD");
      const decomposed = await handleDriftRemediation(
        params.ticket,
        postDrift,
        stat.stdout.trim(),
        params.cycle,
        params.ctx,
      );
      params.ctx.tracer.recordSpan({
        cycle: params.cycle,
        sliceId: params.ticket.id,
        phase: params.phase,
        outcome: decomposed ? "decomposed" : "escalated",
        durationMs: performance.now() - tPhase,
        detail: postDrift.message,
        logFile: params.logPath,
        toolCalls: watchdog.toolCallCount,
        contextTokens: lastCtx?.tokens,
        contextLimit: lastCtx?.limit,
        diffLines,
      });
      return { ok: false, decomposed };
    }
    const softDiffWarning = watchdog.checkSoftDiffWarning(postMetrics);
    params.ctx.tracer.recordSpan({
      cycle: params.cycle,
      sliceId: params.ticket.id,
      phase: params.phase,
      outcome: "pass",
      durationMs: performance.now() - tPhase,
      detail: `${diffFiles} file(s), ${diffLines} line(s) (${weightedLines} weighted)`,
      logFile: params.logPath,
      toolCalls: watchdog.toolCallCount,
      contextTokens: lastCtx?.tokens,
      contextLimit: lastCtx?.limit,
      diffLines,
    });
    return { ok: true, decomposed: false, softDiffWarning };
  } catch (err) {
    watchdog.dispose();
    const drift = watchdog.drift ?? (err instanceof DriftDetectedError ? err : null);
    if (drift) {
      const stat = await sandbox.exec("git diff --stat main..HEAD");
      const decomposed = await handleDriftRemediation(
        params.ticket,
        drift,
        stat.stdout.trim(),
        params.cycle,
        params.ctx,
      );
      params.ctx.tracer.recordSpan({
        cycle: params.cycle,
        sliceId: params.ticket.id,
        phase: params.phase,
        outcome: decomposed ? "decomposed" : "escalated",
        durationMs: performance.now() - tPhase,
        detail: drift.message,
      });
      return { ok: false, decomposed };
    }
    params.ctx.tracer.recordSpan({
      cycle: params.cycle,
      sliceId: params.ticket.id,
      phase: params.phase,
      outcome: "fail",
      durationMs: performance.now() - tPhase,
      detail: err instanceof Error ? err.message : String(err),
    });
    throw err;
  } finally {
    watchdog.dispose();
    try {
      projectLogToMemory(params.logPath);
    } catch {
      // Non-fatal: raw log stays intact even if memory projection fails
    }
  }
}
