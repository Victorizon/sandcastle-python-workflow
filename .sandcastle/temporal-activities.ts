/**
 * Temporal Activities wrapping Sandcastle's existing Docker containers,
 * local_tracker.py graph, Git reconciliation, runtime-signature capture, and merge gate.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import * as sandcastle from "@ai-hero/sandcastle";
import { Context } from "@temporalio/activity";
import { createAgent, createDockerSandbox } from "./agent-factory.js";
import { RunTracer, projectLogToMemory } from "./diagnostics.js";
import { DEFAULT_DRIFT_CONFIG, DriftDetectedError, parseGitNumstat } from "./drift-watchdog.js";
import { mergeAndVerifyBatch as runMergeGate } from "./merge-gate.js";
import { notifyOperator as dispatchOperatorNotification } from "./notify-operator.js";
import { formatPowEvidenceForReviewer, runSliceProofOfWork } from "./pow-verifier.js";
import { assessStrategicRisk, assessTicketSizeRisk, commitScratchState } from "./preflight.js";
import { resolvePythonBin } from "./resilience.js";
import { buildReviewScopeContext, recordScopeDiscovery } from "./scope-guard.js";
import {
  type PlannedTicket,
  type SliceRuntimeContext,
  handleDriftRemediation,
  parseVerdict,
  runWatchedContainer,
} from "./slice-container.js";
import { runStrategistTriageActivity } from "./temporal-strategist.js";
import {
  type BuilderPhaseResult,
  type FindingRecord,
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
  extractTicketLineBudget,
  isDiffSizeOnlyVerdict,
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

function normalizeFindingId(summary: string): string {
  return summary
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/gu, "-")
    .replaceAll(/^-|-$/gu, "")
    .slice(0, 64);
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
        const guardRes = await verifySandbox.exec("python scripts/test_guard.py --base main");
        if (guardRes.exitCode !== 0) {
          tracer.recordSpan({ cycle: 1, sliceId: ticket.id, phase: "verify", outcome: "fail", durationMs: performance.now() - t0, detail: "test_guard tamper block" });
          return {
            passed: false, tamperBlocked: true, candidateSha: getBranchSha(ticket.branch),
            failureDetails: guardRes.stdout.slice(-2000),
          };
        }
        const checkRes = await verifySandbox.exec(
          "python scripts/check.py && python scripts/adversarial_scan.py --base main",
        );
        tracer.recordSpan({
          cycle: 1, sliceId: ticket.id, phase: "verify", outcome: checkRes.exitCode === 0 ? "pass" : "fail",
          durationMs: performance.now() - t0, detail: checkRes.exitCode === 0 ? "check.py + adversarial_scan passed" : "check.py/adversarial_scan failed",
        });
        return {
          passed: checkRes.exitCode === 0, tamperBlocked: false, candidateSha: getBranchSha(ticket.branch),
          failureDetails: checkRes.exitCode === 0 ? undefined : `${checkRes.stdout}\n${checkRes.stderr}`.trim().slice(-3000),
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

    async runReviewPhase({ ticket, imageName, round, powEvidence, softDiffWarning }): Promise<ReviewPhaseResult> {
      return withPeriodicHeartbeat(`review:${ticket.id}:r${round}`, async () => {
        const t0 = performance.now();
        const tracer = new RunTracer(".sandcastle/logs", false);
        mkdirSync(".sandcastle/logs", { recursive: true });
        const reviewLogPath = `.sandcastle/logs/${ticket.id.replaceAll(/[^a-z0-9_-]/giu, "-")}-review-r${round}.log`;
        await using reviewSandbox = await sandcastle.createSandbox({
          sandbox: createDockerSandbox(imageName),
          branch: ticket.branch,
        });
        const fullEvidence = softDiffWarning
          ? `${powEvidence}\n\n[WATCHDOG SOFT-ZONE NOTE] ${softDiffWarning}`
          : powEvidence;
        let ticketMd = "";
        let lineBudget = DEFAULT_DRIFT_CONFIG.maxDiffLines;
        try {
          ticketMd = execFileSync(pythonBin, ["scripts/local_tracker.py", "view", ticket.id], { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
          lineBudget = extractTicketLineBudget(ticketMd, DEFAULT_DRIFT_CONFIG.maxDiffLines);
        } catch { /* fallback to default drift budget */ }
        const preHead = (await reviewSandbox.exec("git rev-parse HEAD")).stdout.trim();
        const preNumstat = await reviewSandbox.exec("git diff --numstat main..HEAD");
        const { files: diffFiles, lines: rawLines, weightedLines } = parseGitNumstat(preNumstat.stdout);
        const scopeCtx = buildReviewScopeContext({
          ticketId: ticket.id, ticketMarkdown: ticketMd, numstatStdout: preNumstat.stdout,
          measuredRawLines: rawLines, lineBudget,
        });
        const review = await reviewSandbox.run({
          name: `Reviewer ${ticket.id} (round ${round})`,
          agent: createAgent("high"),
          promptFile: "./.sandcastle/review-prompt.md",
          promptArgs: {
            TICKET_ID: ticket.id, TICKET_TITLE: ticket.title, BRANCH: ticket.branch,
            POW_EVIDENCE: fullEvidence, SPEC_CONTRACT: scopeCtx.specContractPrompt, SCOPE_AUDIT: scopeCtx.scopeAuditPrompt,
          },
          maxIterations: 1,
          logging: { type: "file", path: reviewLogPath },
        });
        try { projectLogToMemory(reviewLogPath); } catch { /* non-fatal */ }
        // Mechanically enforce read-only review on tracked files & HEAD (ignoring untracked pytest/cache artifacts)
        const postHead = (await reviewSandbox.exec("git rev-parse HEAD")).stdout.trim();
        const postTrackedDirty = (await reviewSandbox.exec("git status --porcelain --untracked-files=no")).stdout.trim();
        const readOnlyIntact = postHead === preHead && postTrackedDirty.length === 0;
        const verdict = parseVerdict(review.stdout);
        const scopeBySummary = new Map((verdict?.scopeFindings ?? []).map((sf) => [sf.summary.trim().toLowerCase(), sf]));
        const findings: FindingRecord[] = (verdict?.blockingIssues ?? []).map((issue) => {
          const sf = scopeBySummary.get(issue.trim().toLowerCase());
          if (sf?.scopeBasis === "unspec_edge_case") recordScopeDiscovery({ ticketId: ticket.id, source: "reviewer", summary: issue });
          return { id: normalizeFindingId(issue), summary: issue, seenCount: 1, ...(sf ? { scopeBasis: sf.scopeBasis, reqId: sf.reqId } : {}) };
        });
        const diffSizeOnly = isDiffSizeOnlyVerdict({
          findings, postCheckPassed: true, measuredRawLines: rawLines, measuredWeightedLines: weightedLines, lineBudget,
        });
        const baseSummary = verdict?.summary ?? "Reviewer returned no structured verdict.";
        const summary = diffSizeOnly
          ? `${baseSummary} (measured: ${rawLines} raw / ${weightedLines} weighted lines across ${diffFiles} file(s) vs limit ${lineBudget})`
          : baseSummary;
        const lastCtx = review.iterations.at(-1)?.contextWindow;
        const approved = Boolean(verdict?.approved) && readOnlyIntact;
        const finalSummary = readOnlyIntact ? summary : `${summary} [BLOCKED: Reviewer modified repository files during read-only review]`;
        tracer.recordSpan({
          cycle: round, sliceId: ticket.id, phase: "review", outcome: approved ? "pass" : "fail",
          durationMs: performance.now() - t0, detail: finalSummary, logFile: reviewLogPath,
          contextTokens: lastCtx?.tokens, contextLimit: lastCtx?.limit, diffLines: rawLines,
        });
        return { approved, postCheckPassed: readOnlyIntact, summary: finalSummary, findings, diffSizeOnly };
      });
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
          return { shippedIds: [...result.shippedIds], blockedIds: [], rolledBack: false, hostOnlyFailure: false };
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

    async runFinalGoalGate(): Promise<{ passed: boolean; summary: string }> {
      heartbeat("finalGoalGate");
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
