/**
 * Temporal Activities wrapping Sandcastle's existing Docker containers,
 * local_tracker.py graph, Git reconciliation, runtime-signature capture, and merge gate.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import * as sandcastle from "@ai-hero/sandcastle";
import { Context } from "@temporalio/activity";
import { createAgent, createDockerSandbox } from "./agent-factory.js";
import { RunTracer } from "./diagnostics.js";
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
  type ReviewPhaseResult,
  type RuntimeSignature,
  type SandcastleActivities,
  type TrackerGraphSnapshot,
  type TrackerTicketSnapshot,
  type VerifyPhaseResult,
  extractTicketLineBudget,
  isDiffSizeOnlyVerdict,
} from "./temporal-types.js";

function heartbeat(detail: string): void {
  try {
    Context.current().heartbeat(detail);
  } catch {
    // Allow calling activities outside a live Temporal worker (e.g., direct unit tests)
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
      execFileSync("git", ["rev-list", "--count", `HEAD..${branch}`], { encoding: "utf8" }).trim(),
    );
    if (count <= 0) return null;
    const sha = execFileSync("git", ["rev-parse", "--short", branch], { encoding: "utf8" }).trim();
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
      const parsed = JSON.parse(raw) as Array<{
        id: string;
        title: string;
        status: string;
        blocked_by?: string[];
        split_depth?: number;
      }>;
      const tickets: TrackerTicketSnapshot[] = parsed.map((t) => ({
        id: t.id,
        title: t.title,
        status: t.status,
        blockedBy: t.blocked_by ?? [],
        splitDepth: t.split_depth ?? 0,
        branch: `sandcastle/${t.id.toLowerCase().replaceAll(/[^a-z0-9/_-]+/gu, "-")}`,
      }));

      const doneStatuses = new Set(["resolved", "wontfix", "split"]);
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
        } else if (t.status === "open" || t.status === "in-progress") {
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
      heartbeat(`build:${ticket.id}`);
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
    },

    async runVerifyPhase({ ticket, imageName }): Promise<VerifyPhaseResult> {
      heartbeat(`verify:${ticket.id}`);
      await using verifySandbox = await sandcastle.createSandbox({
        sandbox: createDockerSandbox(imageName),
        branch: ticket.branch,
      });
      const guardRes = await verifySandbox.exec("python scripts/test_guard.py --base main");
      if (guardRes.exitCode !== 0) {
        return {
          passed: false,
          tamperBlocked: true,
          candidateSha: getBranchSha(ticket.branch),
          failureDetails: guardRes.stdout.slice(-2000),
        };
      }
      const checkRes = await verifySandbox.exec("python scripts/check.py");
      return {
        passed: checkRes.exitCode === 0,
        tamperBlocked: false,
        candidateSha: getBranchSha(ticket.branch),
        failureDetails:
          checkRes.exitCode === 0
            ? undefined
            : `${checkRes.stdout}\n${checkRes.stderr}`.trim().slice(-3000),
      };
    },

    async runPowPhase({ ticket, imageName }): Promise<PowPhaseResult> {
      heartbeat(`pow:${ticket.id}`);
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
    },

    async runReviewPhase({ ticket, imageName, round, powEvidence, softDiffWarning }): Promise<ReviewPhaseResult> {
      heartbeat(`review:${ticket.id}:r${round}`);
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
      const preNumstat = await reviewSandbox.exec("git diff --numstat main..HEAD");
      const scopeCtx = buildReviewScopeContext({
        ticketId: ticket.id, ticketMarkdown: ticketMd, numstatStdout: preNumstat.stdout,
        measuredRawLines: parseGitNumstat(preNumstat.stdout).lines, lineBudget,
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
      });
      const postCheck = await reviewSandbox.exec("python scripts/check.py && python scripts/adversarial_scan.py --base main");
      const numstatRes = await reviewSandbox.exec("git diff --numstat main..HEAD");
      const { files: diffFiles, lines: rawLines, weightedLines } = parseGitNumstat(numstatRes.stdout);
      const verdict = parseVerdict(review.stdout);
      const scopeBySummary = new Map((verdict?.scopeFindings ?? []).map((sf) => [sf.summary.trim().toLowerCase(), sf]));
      const findings: FindingRecord[] = (verdict?.blockingIssues ?? []).map((issue) => {
        const sf = scopeBySummary.get(issue.trim().toLowerCase());
        if (sf?.scopeBasis === "unspec_edge_case") recordScopeDiscovery({ ticketId: ticket.id, source: "reviewer", summary: issue });
        return { id: normalizeFindingId(issue), summary: issue, seenCount: 1, ...(sf ? { scopeBasis: sf.scopeBasis, reqId: sf.reqId } : {}) };
      });
      const diffSizeOnly = isDiffSizeOnlyVerdict({
        findings,
        postCheckPassed: postCheck.exitCode === 0,
        measuredRawLines: rawLines,
        measuredWeightedLines: weightedLines,
        lineBudget,
      });
      const baseSummary = verdict?.summary ?? "Reviewer returned no structured verdict.";
      const summary = diffSizeOnly
        ? `${baseSummary} (measured: ${rawLines} raw / ${weightedLines} weighted lines across ${diffFiles} file(s) vs limit ${lineBudget})`
        : baseSummary;
      return {
        approved: Boolean(verdict?.approved),
        postCheckPassed: postCheck.exitCode === 0,
        summary,
        findings,
        diffSizeOnly,
      };
    },

    async runFixPhase({ ticket, imageName, source, details }): Promise<BuilderPhaseResult> {
      heartbeat(`fix:${ticket.id}`);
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
        logPath: `.sandcastle/logs/${safeId}-implement.log`,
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
    },

    async runSplitPhase({ ticket, imageName, reason }): Promise<{ decomposed: boolean; summary: string }> {
      heartbeat(`split:${ticket.id}`);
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
    },

    async mergeAndVerifyBatch({ tickets, imageName, wave }): Promise<MergeBatchResult> {
      heartbeat(`merge:wave-${wave}`);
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
      heartbeat(`strategist:${params.ticket.id}`);
      return runStrategistTriageActivity(params);
    },

    async notifyOperator(params) {
      await dispatchOperatorNotification(params);
    },
  };
}
