/**
 * Temporal Activities wrapping Sandcastle's existing Docker containers,
 * local_tracker.py graph, Git reconciliation, runtime-signature capture, and merge gate.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import * as sandcastle from "@ai-hero/sandcastle";
import { Context } from "@temporalio/activity";
import { createDockerSandbox } from "./agent-factory.js";
import { parseVerifyReport } from "./dashboard.js";
import { RunTracer } from "./diagnostics.js";
import { DriftDetectedError } from "./drift-watchdog.js";
import { mergeAndVerifyBatch as runMergeGate } from "./merge-gate.js";
import { notifyOperator as dispatchOperatorNotification } from "./notify-operator.js";
import { formatPowEvidenceForReviewer, runSliceProofOfWork } from "./pow-verifier.js";
import { assessStrategicRisk, assessTicketSizeRisk, commitScratchState } from "./preflight.js";
import { resolvePythonBin } from "./resilience.js";
import {
  type PlannedTicket,
  type SliceRuntimeContext,
  handleDriftRemediation,
  runWatchedContainer,
} from "./slice-container.js";
import { executeReviewPhase } from "./slice-review.js";
import { runStrategistTriageActivity } from "./temporal-strategist.js";
import {
  type BuilderPhaseResult,
  type GitReconcileResult,
  type MergeBatchResult,
  type PowPhaseResult,
  type RawTrackerTicket,
  type ReviewPhaseResult,
  type RuntimeSignature,
  type SandcastleActivities,
  type TrackerGraphSnapshot,
  type TrackerTicketSnapshot,
  type VerifyPhaseResult,
  buildTrackerGraphSnapshot,
} from "./temporal-types.js";

const HEARTBEAT_INTERVAL_MS = 30_000;

function heartbeat(detail: string): void {
  try {
    Context.current().heartbeat(detail);
  } catch {
    // Allow calling activities outside a live Temporal worker (e.g., direct unit tests)
  }
}

export async function withPeriodicHeartbeat<T>(
  detail: string,
  fn: () => Promise<T>,
  intervalMs = HEARTBEAT_INTERVAL_MS,
): Promise<T> {
  heartbeat(detail);
  const timer = setInterval(() => heartbeat(detail), intervalMs);
  timer.unref?.();
  try {
    return await fn();
  } finally {
    clearInterval(timer);
  }
}

function toPlannedTicket(t: TrackerTicketSnapshot): PlannedTicket {
  return { id: t.id, title: t.title, branch: t.branch, splitDepth: t.splitDepth };
}

function makeRuntimeContext(imageName: string, pythonBin: string): SliceRuntimeContext {
  const tracer = new RunTracer(".sandcastle/logs", false);
  return { imageName, pythonBin, tracer };
}

function getBranchSha(branch: string): string | null {
  try {
    const count = Number(
      execFileSync("git", ["rev-list", "--count", `HEAD..${branch}`], {
        encoding: "utf8",
        stdio: ["pipe", "pipe", "pipe"],
      }).trim(),
    );
    if (count <= 0) return null;
    const sha = execFileSync("git", ["rev-parse", "--short", branch], {
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
    }).trim();
    return sha || null;
  } catch {
    return null;
  }
}

function captureRuntimeSignature(pythonBin: string, imageName: string): RuntimeSignature {
  let hostPython = "unknown";
  let dockerPython = "unknown";
  try {
    hostPython = execFileSync(pythonBin, ["--version"], { encoding: "utf8" }).trim();
  } catch {
    // ignore
  }
  try {
    dockerPython = execFileSync("docker", ["run", "--rm", imageName, "python", "--version"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    // ignore
  }
  return { hostPython, dockerPython };
}

export function createSandcastleActivities(): SandcastleActivities {
  const pythonBin = resolvePythonBin();

  return {
    async loadTrackerGraph(): Promise<TrackerGraphSnapshot> {
      heartbeat("loadTrackerGraph");
      const raw = execFileSync(pythonBin, ["scripts/local_tracker.py", "list", "--json"], {
        encoding: "utf8",
      });
      return buildTrackerGraphSnapshot(JSON.parse(raw) as RawTrackerTicket[]);
    },

    async reconcileSliceGit(branch: string, ticketId?: string): Promise<GitReconcileResult> {
      heartbeat(`reconcile:${branch}`);
      const baseSha = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
        encoding: "utf8",
      }).trim();
      const candidateSha = getBranchSha(branch);
      const porcelain = execFileSync("git", ["status", "--porcelain"], {
        encoding: "utf8",
      }).trim();
      let strategicReasons: readonly string[] = [];
      let oversizedReasons: readonly string[] = [];
      if (ticketId) {
        try {
          const md = execFileSync(pythonBin, ["scripts/local_tracker.py", "view", ticketId], {
            encoding: "utf8",
            stdio: ["pipe", "pipe", "pipe"],
          });
          strategicReasons = assessStrategicRisk(md).reasons;
          oversizedReasons = assessTicketSizeRisk(md).reasons;
        } catch {
          // Non-fatal if ticket markdown cannot be read
        }
      }
      return {
        baseSha,
        candidateSha,
        hasUncommittedEdits: porcelain.length > 0,
        strategicReasons,
        oversizedReasons,
      };
    },

    async runBuilderPhase({ ticket, imageName }): Promise<BuilderPhaseResult> {
      return withPeriodicHeartbeat(`build:${ticket.id}`, async () => {
        mkdirSync(".sandcastle/logs", { recursive: true });
        const safeId = ticket.id.replaceAll(/[^a-z0-9_-]/giu, "-");
        const ctx = makeRuntimeContext(imageName, pythonBin);
        const res = await runWatchedContainer({
          ticket: toPlannedTicket(ticket),
          cycle: 1,
          phase: "implement",
          name: `Builder ${ticket.id}`,
          promptFile: "./.sandcastle/implement-prompt.md",
          promptArgs: { TICKET_ID: ticket.id, TICKET_TITLE: ticket.title, BRANCH: ticket.branch },
          startedAtMs: Date.now(),
          logPath: `.sandcastle/logs/${safeId}-implement.log`,
          recordPostMetrics: true,
          ctx,
        });
        const candidateSha = getBranchSha(ticket.branch);
        return {
          ok: res.ok,
          decomposed: res.decomposed,
          candidateSha,
          savedCommitOnToolCap: !res.ok && !res.decomposed && candidateSha !== null,
          softDiffWarning: res.softDiffWarning ?? null,
          failureReason: res.ok ? undefined : "Builder did not complete cleanly.",
        };
      });
    },

    async runVerifyPhase({ ticket, imageName }): Promise<VerifyPhaseResult> {
      return withPeriodicHeartbeat(`verify:${ticket.id}`, async () => {
        const t0 = performance.now();
        const tracer = new RunTracer(".sandcastle/logs", false);
        await using verifySandbox = await sandcastle.createSandbox({
          sandbox: createDockerSandbox(imageName),
          branch: ticket.branch,
        });
        const checkRes = await verifySandbox.exec(
          "python scripts/check.py && python scripts/adversarial_scan.py --base main",
        );
        const passed = checkRes.exitCode === 0;
        const candidateSha = getBranchSha(ticket.branch);
        if (!passed) {
          const guardRes = await verifySandbox.exec("python scripts/test_guard.py --base main");
          const tamperBlocked = guardRes.exitCode !== 0;
          tracer.recordSpan({
            cycle: 1,
            sliceId: ticket.id,
            phase: "verify",
            outcome: "fail",
            durationMs: performance.now() - t0,
            detail: tamperBlocked ? "test_guard tamper block" : "check.py/adversarial_scan failed",
          });
          return {
            passed: false,
            tamperBlocked,
            candidateSha,
            failureDetails: (tamperBlocked ? guardRes.stdout : `${checkRes.stdout}\n${checkRes.stderr}`)
              .trim()
              .slice(-3000),
          };
        }
        const report = parseVerifyReport(checkRes.stdout, candidateSha);
        tracer.recordSpan({
          cycle: 1,
          sliceId: ticket.id,
          phase: "verify",
          outcome: "pass",
          durationMs: performance.now() - t0,
          detail: "check.py + adversarial_scan passed",
        });
        return {
          passed: true,
          tamperBlocked: false,
          candidateSha,
          verifySummary: report.verifySummary,
          adversarialScanReport: report.adversarialScanReport,
        };
      });
    },

    async runPowPhase({ ticket, imageName }): Promise<PowPhaseResult> {
      return withPeriodicHeartbeat(`pow:${ticket.id}`, async () => {
        const tracer = new RunTracer(".sandcastle/logs", false);
        const verdict = await runSliceProofOfWork({
          imageName,
          ticket: toPlannedTicket(ticket),
          cycle: 1,
          tracer,
        });
        if (!verdict) {
          return {
            status: "unavailable",
            summary: "Proof-of-Work verdict unavailable (session/export failed).",
            evidenceText: formatPowEvidenceForReviewer(null),
          };
        }
        return {
          status: "available",
          summary: verdict.summary,
          evidenceText: formatPowEvidenceForReviewer(verdict),
          defectFound: verdict.status === "defect_found",
          failingEvidence: verdict.failingEvidence,
        };
      });
    },

    async runReviewPhase(params): Promise<ReviewPhaseResult> {
      return withPeriodicHeartbeat(`review:${params.ticket.id}:r${params.round}`, () =>
        executeReviewPhase({ ...params, pythonBin }),
      );
    },

    async runFixPhase({ ticket, imageName, source, details }): Promise<BuilderPhaseResult> {
      return withPeriodicHeartbeat(`fix:${ticket.id}`, async () => {
        mkdirSync(".sandcastle/logs", { recursive: true });
        const safeId = ticket.id.replaceAll(/[^a-z0-9_-]/giu, "-");
        const ctx = makeRuntimeContext(imageName, pythonBin);
        const res = await runWatchedContainer({
          ticket: toPlannedTicket(ticket),
          cycle: 1,
          phase: "fix",
          name: `Fixer ${ticket.id}`,
          promptFile: "./.sandcastle/fix-prompt.md",
          promptArgs: {
            TICKET_ID: ticket.id,
            TICKET_TITLE: ticket.title,
            BRANCH: ticket.branch,
            FAILURE_SOURCE: source,
            FAILURE_DETAILS: details,
          },
          startedAtMs: Date.now(),
          logPath: `.sandcastle/logs/${safeId}-fix-${Date.now()}.log`,
          recordPostMetrics: false,
          ctx,
        });
        const candidateSha = getBranchSha(ticket.branch);
        return {
          ok: res.ok,
          decomposed: res.decomposed,
          candidateSha,
          savedCommitOnToolCap: !res.ok && !res.decomposed && candidateSha !== null,
          softDiffWarning: res.softDiffWarning ?? null,
        };
      });
    },

    async runSplitPhase({ ticket, imageName, reason }): Promise<{ decomposed: boolean; summary: string }> {
      return withPeriodicHeartbeat(`split:${ticket.id}`, async () => {
        const ctx = makeRuntimeContext(imageName, pythonBin);
        const decomposed = await handleDriftRemediation(
          toPlannedTicket(ticket),
          new DriftDetectedError("diff_size_explosion", reason),
          "(operator/workflow requested split)",
          1,
          ctx,
        );
        return {
          decomposed,
          summary: decomposed
            ? `Split ${ticket.id} into ordered child slices.`
            : `Could not auto-split ${ticket.id}.`,
        };
      });
    },

    async mergeAndVerifyBatch({ tickets, imageName, wave }): Promise<MergeBatchResult> {
      return withPeriodicHeartbeat(`merge:wave-${wave}`, async () => {
        const ctx = makeRuntimeContext(imageName, pythonBin);
        const planned = tickets.map(toPlannedTicket);
        const result = await runMergeGate(planned, wave, ctx);
        if (result.ok && result.blockedIds.length === 0) {
          return {
            shippedIds: [...result.shippedIds],
            blockedIds: [],
            rolledBack: false,
            hostOnlyFailure: false,
            verifiedHeadSha: result.verifiedHeadSha,
          };
        }
        const runtimeSignature = captureRuntimeSignature(pythonBin, imageName);
        return {
          shippedIds: [...result.shippedIds],
          blockedIds: [...result.blockedIds],
          rolledBack: result.blockedIds.length > 0,
          hostOnlyFailure: result.blockedIds.length > 0,
          failureDetails: result.summary,
          runtimeSignature,
        };
      });
    },

    async runFinalGoalGate(params): Promise<{ passed: boolean; summary: string }> {
      heartbeat("finalGoalGate");
      const expectedSha = params?.verifiedHeadSha?.trim();
      if (expectedSha) {
        try {
          const currentHead = execFileSync("git", ["rev-parse", "HEAD"], {
            encoding: "utf8",
            stdio: ["pipe", "pipe", "pipe"],
          }).trim();
          const dirty = execFileSync("git", ["status", "--porcelain"], {
            encoding: "utf8",
            stdio: ["pipe", "pipe", "pipe"],
          }).trim();
          if (currentHead === expectedSha && dirty.length === 0) {
            return {
              passed: true,
              summary: `Final host scripts/check.py already verified at clean HEAD ${currentHead.slice(0, 12)} (deduplicated).`,
            };
          }
        } catch {
          // Fall through to full check.py if git inspection fails
        }
      }
      try {
        execFileSync(pythonBin, ["scripts/check.py"], { stdio: "inherit" });
        return { passed: true, summary: "Final host scripts/check.py PASSED." };
      } catch (err) {
        return {
          passed: false,
          summary: err instanceof Error ? err.message : String(err),
        };
      }
    },

    async recordHostFailureHandoff({ ticketIds, details, runtimeSignature }): Promise<void> {
      const sig = runtimeSignature
        ? `Runtimes: Host=${runtimeSignature.hostPython} | Docker=${runtimeSignature.dockerPython}`
        : "";
      const body = `[Host-Only Verification Rollback] ${details}${sig ? ` | ${sig}` : ""}`;
      for (const id of ticketIds) {
        try {
          execFileSync(pythonBin, ["scripts/local_tracker.py", "comment", id, "--body", body], {
            stdio: "inherit",
          });
        } catch {
          // best-effort comment
        }
      }
      commitScratchState("chore(temporal): record host-vs-docker runtime mismatch handoff");
    },

    async runStrategistTriage(params) {
      return withPeriodicHeartbeat(`strategist:${params.ticket.id}`, async () => {
        const t0 = performance.now();
        const res = await runStrategistTriageActivity(params);
        new RunTracer(".sandcastle/logs", false).recordSpan({
          cycle: 1, sliceId: params.ticket.id, phase: "strategist",
          outcome: res.classification === "strategic" ? "escalated" : "pass",
          durationMs: performance.now() - t0, detail: `${res.classification}: ${res.recommendedAction}`,
        });
        return res;
      });
    },

    async notifyOperator(params) {
      await dispatchOperatorNotification(params);
    },
  };
}
