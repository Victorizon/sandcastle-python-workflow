/**
 * Isolated worktree execution for fresh-context adversarial slice review.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import * as sandcastle from "@ai-hero/sandcastle";
import { createAgent, createDockerSandbox } from "./agent-factory.js";
import { RunTracer, projectLogToMemory } from "./diagnostics.js";
import { DEFAULT_DRIFT_CONFIG, parseGitNumstat } from "./drift-watchdog.js";
import { buildReviewScopeContext, recordScopeDiscovery } from "./scope-guard.js";
import { parseVerdict } from "./slice-container.js";
import {
  type FindingRecord,
  type ReviewPhaseResult,
  type TrackerTicketSnapshot,
  extractTicketLineBudget,
  isDiffSizeOnlyVerdict,
} from "./temporal-types.js";

function normalizeFindingId(summary: string): string {
  return summary
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/gu, "-")
    .replaceAll(/^-|-$/gu, "")
    .slice(0, 64);
}

export function cleanupReviewWorktreeAndBranch(
  worktreePath: string | null,
  reviewBranch: string,
  cwd?: string,
): void {
  const execOpts = cwd ? { cwd, stdio: "ignore" as const } : { stdio: "ignore" as const };
  if (worktreePath) {
    try {
      execFileSync("git", ["worktree", "remove", "--force", worktreePath], execOpts);
    } catch {
      /* already removed by closeSandboxAndWorktree or locked */
    }
    if (existsSync(worktreePath)) {
      try {
        rmSync(worktreePath, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
    try {
      execFileSync("git", ["worktree", "prune"], execOpts);
    } catch {
      /* ignore */
    }
  }
  try {
    execFileSync("git", ["branch", "-D", reviewBranch], execOpts);
  } catch {
    /* ignore */
  }
}

export async function executeReviewPhase(params: {
  readonly ticket: TrackerTicketSnapshot;
  readonly imageName: string;
  readonly round: number;
  readonly powEvidence: string;
  readonly softDiffWarning: string | null;
  readonly verifySummary?: string;
  readonly adversarialScanReport?: string;
  readonly pythonBin: string;
}): Promise<ReviewPhaseResult> {
  const {
    ticket,
    imageName,
    round,
    powEvidence,
    softDiffWarning,
    verifySummary,
    adversarialScanReport,
    pythonBin,
  } = params;
  const t0 = performance.now();
  const tracer = new RunTracer(".sandcastle/logs", false);
  mkdirSync(".sandcastle/logs", { recursive: true });
  const safeId = ticket.id.replaceAll(/[^a-z0-9_-]/giu, "-");
  const reviewLogPath = `.sandcastle/logs/${safeId}-review-r${round}.log`;
  const reviewBranch = `sandcastle-review/${safeId}-r${round}-${Date.now()}`;
  let reviewWorktreePath: string | null = null;

  try {
    await using reviewSandbox = await sandcastle.createSandbox({
      sandbox: createDockerSandbox(imageName),
      branch: reviewBranch,
      baseBranch: ticket.branch,
    });
    reviewWorktreePath = reviewSandbox.worktreePath;
    const fullEvidence = softDiffWarning
      ? `${powEvidence}\n\n[WATCHDOG SOFT-ZONE NOTE] ${softDiffWarning}`
      : powEvidence;
    let ticketMd = "";
    let lineBudget = DEFAULT_DRIFT_CONFIG.maxDiffLines;
    try {
      ticketMd = execFileSync(pythonBin, ["scripts/local_tracker.py", "view", ticket.id], {
        encoding: "utf8",
        stdio: ["pipe", "pipe", "pipe"],
      });
      lineBudget = extractTicketLineBudget(ticketMd, DEFAULT_DRIFT_CONFIG.maxDiffLines);
    } catch {
      /* fallback to default drift budget */
    }
    const preCombined = (
      await reviewSandbox.exec("git rev-parse HEAD && printf '\\n__NUMSTAT__\\n' && git diff --numstat main..HEAD")
    ).stdout;
    const [preHeadRaw = "", preNumstatOut = ""] = preCombined.split("__NUMSTAT__");
    const preHead = preHeadRaw.trim();
    const { files: diffFiles, lines: rawLines, weightedLines } = parseGitNumstat(preNumstatOut);
    const scopeCtx = buildReviewScopeContext({
      ticketId: ticket.id,
      ticketMarkdown: ticketMd,
      numstatStdout: preNumstatOut,
      measuredRawLines: rawLines,
      lineBudget,
    });
    let scanReport = adversarialScanReport?.trim() ?? "";
    if (!scanReport || scanReport === "(adversarial scan output unavailable)") {
      const scanRes = await reviewSandbox.exec("python scripts/adversarial_scan.py --base main");
      scanReport =
        `${scanRes.stdout}\n${scanRes.stderr}`.trim() || "(adversarial scan produced no output)";
    }
    const verifyMetrics =
      verifySummary?.trim() || "scripts/check.py PASSED on HEAD (detailed metrics unavailable).";

    const review = await reviewSandbox.run({
      name: `Reviewer ${ticket.id} (round ${round})`,
      agent: createAgent("high"),
      promptFile: "./.sandcastle/review-prompt.md",
      promptArgs: {
        TICKET_ID: ticket.id,
        TICKET_TITLE: ticket.title,
        BRANCH: ticket.branch,
        POW_EVIDENCE: fullEvidence,
        SPEC_CONTRACT: scopeCtx.specContractPrompt,
        SCOPE_AUDIT: scopeCtx.scopeAuditPrompt,
        VERIFY_METRICS: verifyMetrics,
        ADVERSARIAL_SCAN_REPORT: scanReport,
      },
      maxIterations: 1,
      logging: { type: "file", path: reviewLogPath },
    });
    try {
      projectLogToMemory(reviewLogPath);
    } catch {
      /* non-fatal */
    }
    // Mechanically enforce read-only review on tracked files & HEAD (ignoring untracked pytest/cache artifacts)
    const postCombined = (
      await reviewSandbox.exec(
        "git rev-parse HEAD && printf '\\n__DIRTY__\\n' && git status --porcelain --untracked-files=no",
      )
    ).stdout;
    const [postHeadRaw = "", postDirtyRaw = ""] = postCombined.split("__DIRTY__");
    const readOnlyIntact = postHeadRaw.trim() === preHead && postDirtyRaw.trim().length === 0;
    const verdict = parseVerdict(review.stdout);
    const scopeBySummary = new Map(
      (verdict?.scopeFindings ?? []).map((sf) => [sf.summary.trim().toLowerCase(), sf]),
    );
    const findings: FindingRecord[] = (verdict?.blockingIssues ?? []).map((issue) => {
      const sf = scopeBySummary.get(issue.trim().toLowerCase());
      if (sf?.scopeBasis === "unspec_edge_case") {
        recordScopeDiscovery({ ticketId: ticket.id, source: "reviewer", summary: issue });
      }
      return {
        id: normalizeFindingId(issue),
        summary: issue,
        seenCount: 1,
        ...(sf ? { scopeBasis: sf.scopeBasis, reqId: sf.reqId } : {}),
      };
    });
    const diffSizeOnly = isDiffSizeOnlyVerdict({
      findings,
      postCheckPassed: true,
      measuredRawLines: rawLines,
      measuredWeightedLines: weightedLines,
      lineBudget,
    });
    const baseSummary = verdict?.summary ?? "Reviewer returned no structured verdict.";
    const summary = diffSizeOnly
      ? `${baseSummary} (measured: ${rawLines} raw / ${weightedLines} weighted lines across ${diffFiles} file(s) vs limit ${lineBudget})`
      : baseSummary;
    const lastCtx = review.iterations.at(-1)?.contextWindow;
    const approved = Boolean(verdict?.approved) && readOnlyIntact;
    const finalSummary = readOnlyIntact
      ? summary
      : `${summary} [BLOCKED: Reviewer modified repository files during read-only review]`;
    tracer.recordSpan({
      cycle: round,
      sliceId: ticket.id,
      phase: "review",
      outcome: approved ? "pass" : "fail",
      durationMs: performance.now() - t0,
      detail: finalSummary,
      logFile: reviewLogPath,
      contextTokens: lastCtx?.tokens,
      contextLimit: lastCtx?.limit,
      diffLines: rawLines,
    });
    return { approved, postCheckPassed: readOnlyIntact, summary: finalSummary, findings, diffSizeOnly };
  } finally {
    cleanupReviewWorktreeAndBranch(reviewWorktreePath, reviewBranch);
  }
}
