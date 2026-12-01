/**
 * Lightweight in-memory slice state sink & check-metric parser (`.sandcastle/dashboard.ts`).
 *
 * Replaces the old `:4311` HTTP dashboard server (now superseded by Temporal Web UI `:8233`).
 * Retains only the shared types, check.py metric parser, and in-memory state recorder used by
 * `slice-container.ts`, `merge-gate.ts`, `temporal-activities.ts`, and `prototype.ts`.
 */

import type { AgentStreamEvent } from "@ai-hero/sandcastle";

export type SliceStage =
  | "queued"
  | "implementing"
  | "verifying"
  | "reviewing"
  | "remediating"
  | "merging"
  | "merged"
  | "split"
  | "needs_human";

export interface ChallengeRecord {
  readonly timestamp: string;
  readonly source: "reviewer" | "test_guard" | "mutation_check" | "drift_watchdog";
  readonly finding: string;
  readonly outcome: "fixed" | "split" | "blocked" | "escalated";
}

export interface WatchdogSnapshot {
  readonly elapsedSec: number;
  readonly maxSec: number;
  readonly toolCalls: number;
  readonly maxToolCalls: number;
  readonly diffLines: number;
  readonly maxDiffLines: number;
  readonly contextPercent: number;
}

export type StopReason =
  | "review_limit_reached"
  | "infrastructure_error"
  | "verification_failed"
  | "watchdog_limit_reached"
  | "tamper_blocked"
  | "decision_needed";

export const STOP_REASON_LABELS: Record<StopReason, string> = {
  review_limit_reached: "Review limit reached",
  infrastructure_error: "Infrastructure error",
  verification_failed: "Verification failed",
  watchdog_limit_reached: "Watchdog limit reached",
  tamper_blocked: "Tamper blocked",
  decision_needed: "Decision needed",
};

export interface SliceCard {
  readonly id: string;
  readonly title: string;
  readonly branch: string;
  readonly stage: SliceStage;
  readonly splitDepth: number;
  readonly pmSummary: string;
  readonly stopReason?: StopReason;
  readonly stopBadge?: string;
  readonly lastPhase?: string;
  readonly savedCheckpoint?: string;
  readonly nextAction?: string;
  readonly watchdog: WatchdogSnapshot;
  readonly challenges: readonly ChallengeRecord[];
}

export interface DashboardState {
  readonly runStatus: "running" | "complete" | "blocked";
  readonly cycle: number;
  readonly headline: string;
  readonly slices: readonly SliceCard[];
}

export function parseCheckMetrics(output: string): {
  coveragePercent: number | null;
  mutationScore: number | null;
} {
  const covMatch = /Coverage floor PASS:\s*([0-9]+(?:\.[0-9]+)?)%/u.exec(output);
  const mutMatch = /Mutation score:\s*\d+\/\d+\s*killed\s*\(([0-9]+(?:\.[0-9]+)?)%\)/u.exec(output);
  return {
    coveragePercent: covMatch?.[1] ? Number.parseFloat(covMatch[1]) : null,
    mutationScore: mutMatch?.[1] ? Number.parseFloat(mutMatch[1]) : null,
  };
}

export function summarizeAgentEventForPm(event: AgentStreamEvent): string | null {
  if (event.type !== "toolCall") return null;
  const args = event.formattedArgs.toLowerCase();
  if (args.includes("pytest") || args.includes("check.py")) return "Running Verifier & tests";
  if (args.includes("git diff") || args.includes("git status")) return "Inspecting git diff";
  if (event.name.toLowerCase().includes("edit") || event.name.toLowerCase().includes("write")) {
    return "Writing slice implementation";
  }
  return null;
}

export class PMDashboard {
  private runStatus: DashboardState["runStatus"] = "running";
  private cycle = 0;
  private headline = "Initializing Sandcastle...";
  private readonly slices = new Map<string, SliceCard>();

  constructor(_opts?: { mode?: string; dockerImage?: string; maxCycles?: number }) {}

  setCycle(cycle: number, headline: string): void {
    this.cycle = cycle;
    this.headline = headline;
  }

  setRunStatus(status: DashboardState["runStatus"], headline: string): void {
    this.runStatus = status;
    this.headline = headline;
  }

  upsertSlice(
    id: string,
    patch: Partial<Omit<SliceCard, "id" | "watchdog" | "challenges">> & {
      watchdog?: Partial<WatchdogSnapshot>;
    },
  ): void {
    const prev = this.slices.get(id);
    const watchdog: WatchdogSnapshot = {
      elapsedSec: patch.watchdog?.elapsedSec ?? prev?.watchdog.elapsedSec ?? 0,
      maxSec: patch.watchdog?.maxSec ?? prev?.watchdog.maxSec ?? 1200,
      toolCalls: patch.watchdog?.toolCalls ?? prev?.watchdog.toolCalls ?? 0,
      maxToolCalls: patch.watchdog?.maxToolCalls ?? prev?.watchdog.maxToolCalls ?? 45,
      diffLines: patch.watchdog?.diffLines ?? prev?.watchdog.diffLines ?? 0,
      maxDiffLines: patch.watchdog?.maxDiffLines ?? prev?.watchdog.maxDiffLines ?? 400,
      contextPercent: patch.watchdog?.contextPercent ?? prev?.watchdog.contextPercent ?? 0,
    };
    this.slices.set(id, {
      id,
      title: patch.title ?? prev?.title ?? id,
      branch: patch.branch ?? prev?.branch ?? "",
      stage: patch.stage ?? prev?.stage ?? "queued",
      splitDepth: patch.splitDepth ?? prev?.splitDepth ?? 0,
      pmSummary: patch.pmSummary ?? prev?.pmSummary ?? "",
      stopReason: patch.stopReason ?? prev?.stopReason,
      stopBadge: patch.stopBadge ?? prev?.stopBadge,
      lastPhase: patch.lastPhase ?? prev?.lastPhase,
      savedCheckpoint: patch.savedCheckpoint ?? prev?.savedCheckpoint,
      nextAction: patch.nextAction ?? prev?.nextAction,
      watchdog,
      challenges: prev?.challenges ?? [],
    });
  }

  recordChallenge(sliceId: string, entry: Omit<ChallengeRecord, "timestamp">): void {
    const prev = this.slices.get(sliceId);
    if (!prev) return;
    this.slices.set(sliceId, {
      ...prev,
      challenges: [...prev.challenges, { ...entry, timestamp: new Date().toISOString() }],
    });
  }

  addEvent(_ev: { sliceId?: string; level: string; headline: string; detail?: string }): void {}

  getState(): DashboardState {
    return {
      runStatus: this.runStatus,
      cycle: this.cycle,
      headline: this.headline,
      slices: [...this.slices.values()],
    };
  }
}
