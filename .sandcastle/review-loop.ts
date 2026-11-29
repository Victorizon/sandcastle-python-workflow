/**
 * Deep module owning Phase C of the single-slice lifecycle:
 * Proof-of-Work Verifier + Adaptive Adversarial Reviewer loop (2 completed rounds default,
 * 1 progress-granted final 3rd round when blockers narrow) + bounded infrastructure retry.
 */

import path from "node:path";
import { parseCheckMetrics } from "./dashboard.js";
import { parsePositiveEnvNumber } from "./drift-watchdog.js";
import { writePmHtmlReport } from "./pm-report.js";
import type { PowVerdict } from "./pow-verifier.js";
import {
  type PlannedTicket,
  type SliceRuntimeContext,
  getBranchCheckpoint,
  parseVerdict,
} from "./slice-container.js";
import type { SliceRunnerOps } from "./slice-runner.js";

export const BASE_REVIEW_ROUNDS = Math.min(
  4,
  Math.max(2, Math.floor(parsePositiveEnvNumber(process.env["SANDCASTLE_MAX_REVIEW_ROUNDS"], 2))),
);
const MAX_INFRA_RETRIES = 1;

function normalizeBlockerKey(issue: string): string {
  return issue.trim().toLowerCase().replaceAll(/\s+/gu, " ");
}

/** True when round N verified progress vs round N-1 (fewer blockers or at least 1 prior blocker resolved). */
export function hasReviewProgress(
  prevIssues: readonly string[],
  currIssues: readonly string[],
): boolean {
  if (prevIssues.length === 0 || currIssues.length === 0) return false;
  const prevSet = new Set(prevIssues.map(normalizeBlockerKey));
  const currSet = new Set(currIssues.map(normalizeBlockerKey));
  if (currSet.size < prevSet.size) return true;
  for (const prev of prevSet) {
    if (!currSet.has(prev)) return true;
  }
  return false;
}

function writeReviewDecisionBrief(params: {
  readonly ticket: PlannedTicket;
  readonly completedReviews: number;
  readonly bonusGranted: boolean;
  readonly postCheckExit: number;
  readonly powVerdict: PowVerdict | null;
  readonly blockers: readonly string[];
  readonly logPath: string;
}): string | null {
  const { ticket, completedReviews, bonusGranted, postCheckExit, powVerdict, blockers, logPath } = params;
  const safeId = ticket.id.replaceAll(/[^a-z0-9_-]/giu, "-");
  const checkpoint = getBranchCheckpoint(ticket.branch) ?? ticket.branch;
  try {
    return writePmHtmlReport(
      {
        kind: "factory",
        slug: `decision-${safeId}`,
        title: `Decision Brief: ${ticket.id} — ${ticket.title}`,
        status: "attention",
        statusLabel: "Decision Needed · Review Limit Reached",
        executiveSummary: `Factory stopped after ${completedReviews} completed Adversarial Reviewer round(s)${bonusGranted ? " (including 1 progress-granted final round)" : ""}. Your branch checkpoint is preserved — pick Option A, B, or C below to move forward.`,
        metrics: [
          { label: "Saved Checkpoint", value: checkpoint, note: "Ready on local branch" },
          { label: "Automated Gates", value: postCheckExit === 0 ? "PASS" : "FAIL", note: "scripts/check.py + scan" },
          { label: "Review Rounds", value: String(completedReviews), note: bonusGranted ? "Includes bonus round" : "Blockers unchanged" },
          { label: "Remaining Blockers", value: String(blockers.length), note: "Adversarial Reviewer" },
        ],
        sections: [
          {
            heading: "1. What Is Already Built & Verified",
            bullets: [
              `Preserved branch checkpoint: ${checkpoint}`,
              `Deterministic host/container gates (check.py + adversarial scan): ${postCheckExit === 0 ? "PASSED" : "FAILED — inspect before merging"}`,
              `Proof-of-Work verifier: ${powVerdict ? powVerdict.summary : "Not available for this run"}`,
            ],
          },
          {
            heading: "2. Remaining Adversarial Reviewer Blockers",
            bullets: blockers.length > 0 ? blockers : ["Reviewer raised blocking findings or check.py failed."],
          },
          {
            heading: "3. Choose Your Way Forward (Options A / B / C)",
            bullets: [
              `Option A — Accept As-Is: Inspect \`git diff main..${ticket.branch}\` and merge directly if the remaining finding is acceptable.`,
              `Option B — Merge Current Work & Split Blocker: Merge \`${ticket.branch}\` now and open a small follow-up ticket for the remaining blocker.`,
              `Option C — Steer & Run 1 Focused Fixer Pass: Add a 1-line hint (\`python scripts/local_tracker.py comment ${ticket.id} --body "..."\`), set status back to \`open\`, and re-run Factory.`,
            ],
          },
        ],
      },
      path.dirname(logPath),
    );
  } catch {
    return null;
  }
}

export async function runReviewPhase(params: {
  readonly ticket: PlannedTicket;
  readonly cycle: number;
  readonly startedAtMs: number;
  readonly logPath: string;
  readonly powVerdict: PowVerdict | null;
  readonly softDiffWarning?: string | null;
  readonly ctx: SliceRuntimeContext;
  readonly ops: SliceRunnerOps;
}): Promise<{ approved: boolean; decomposed: boolean }> {
  const { ticket, cycle, startedAtMs, logPath, powVerdict, ctx, ops } = params;
  let currentSoftWarning = params.softDiffWarning ?? null;
  const pendingReviewerFindings: string[] = [];
  let maxAllowedReviews = BASE_REVIEW_ROUNDS;
  let bonusGranted = false;
  let prevRoundIssues: readonly string[] = [];
  let completedReviews = 0;

  while (completedReviews < maxAllowedReviews) {
    const round = completedReviews + 1;
    ctx.dashboard.upsertSlice(ticket.id, {
      stage: "reviewing",
      pmSummary: `Fresh Adversarial Reviewer checking diff against spec & CODING_STANDARDS.md (round ${round}/${maxAllowedReviews})...`,
    });

    const tReview = performance.now();
    let reviewResult: {
      readonly reviewStdout: string;
      readonly postCheckExit: number;
      readonly postCheckOut: string;
    } | null = null;
    for (let infraAttempt = 0; infraAttempt <= MAX_INFRA_RETRIES; infraAttempt++) {
      try {
        reviewResult = await ops.runReview({
          ticket,
          round,
          powVerdict,
          softDiffWarning: currentSoftWarning,
          imageName: ctx.imageName,
        });
        break;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (infraAttempt < MAX_INFRA_RETRIES) {
          ctx.dashboard.addEvent({
            sliceId: ticket.id,
            level: "warning",
            headline: `Reviewer round ${round} hit infrastructure error — retrying without consuming review round`,
            detail: msg,
          });
          continue;
        }
        ctx.tracer.recordSpan({
          cycle,
          sliceId: ticket.id,
          phase: "review",
          outcome: "escalated",
          durationMs: performance.now() - tReview,
          detail: `infrastructure error: ${msg}`,
        });
        ops.escalate(
          ticket.id,
          `Reviewer infrastructure error before verdict (round ${round} not consumed): ${msg}`,
          ctx.dashboard,
          ctx.pythonBin,
          {
            stopReason: "infrastructure_error",
            lastPhase: "review",
            branch: ticket.branch,
            nextAction: "Re-run Factory or review saved branch checkpoint directly.",
          },
        );
        return { approved: false, decomposed: false };
      }
    }
    if (!reviewResult) return { approved: false, decomposed: false };

    completedReviews += 1;
    const { reviewStdout, postCheckExit, postCheckOut } = reviewResult;
    const verdict = parseVerdict(reviewStdout);
    if (postCheckExit === 0 && verdict?.approved) {
      for (const prev of pendingReviewerFindings.splice(0)) {
        ctx.dashboard.recordChallenge(ticket.id, { source: "reviewer", finding: prev, outcome: "fixed" });
      }
      ctx.tracer.recordSpan({
        cycle,
        sliceId: ticket.id,
        phase: "review",
        outcome: "pass",
        durationMs: performance.now() - tReview,
        detail: verdict.summary,
      });
      const q = parseCheckMetrics(postCheckOut);
      ctx.dashboard.recordQualityMetrics(q.coveragePercent, q.mutationScore);
      ctx.dashboard.upsertSlice(ticket.id, {
        stage: "merging",
        pmSummary: `Approved by Fresh Reviewer: ${verdict.summary}`,
      });
      ctx.dashboard.addEvent({
        sliceId: ticket.id,
        level: "success",
        headline: "Passed 6 gates & Fresh Adversarial Review",
        detail: verdict.summary,
      });
      return { approved: true, decomposed: false };
    }

    const currIssues = verdict?.blockingIssues ?? [];
    const findingText =
      currIssues.join("; ") || "Reviewer raised blocking findings or check.py failed.";

    if (
      completedReviews === BASE_REVIEW_ROUNDS &&
      !bonusGranted &&
      postCheckExit === 0 &&
      hasReviewProgress(prevRoundIssues, currIssues)
    ) {
      bonusGranted = true;
      maxAllowedReviews = BASE_REVIEW_ROUNDS + 1;
      ctx.dashboard.addEvent({
        sliceId: ticket.id,
        level: "info",
        headline: `Granted 1 final review round (${maxAllowedReviews} max) — blockers narrowed`,
        detail: `Prior blockers narrowed to: ${findingText}`,
      });
    }
    prevRoundIssues = currIssues;

    const atLimit = completedReviews >= maxAllowedReviews;
    ctx.tracer.recordSpan({
      cycle,
      sliceId: ticket.id,
      phase: "review",
      outcome: atLimit ? "escalated" : "fail",
      durationMs: performance.now() - tReview,
      detail: findingText,
    });
    if (atLimit) {
      for (const prev of pendingReviewerFindings.splice(0)) {
        ctx.dashboard.recordChallenge(ticket.id, { source: "reviewer", finding: prev, outcome: "escalated" });
      }
      ctx.dashboard.recordChallenge(ticket.id, {
        source: "reviewer",
        finding: findingText,
        outcome: "escalated",
      });
      const capReason = bonusGranted
        ? `Stopped after ${completedReviews} completed reviews (including 1 progress-granted final round).`
        : `Stopped after ${completedReviews} completed reviews (blockers did not narrow).`;
      const briefPath = writeReviewDecisionBrief({
        ticket,
        completedReviews,
        bonusGranted,
        postCheckExit,
        powVerdict,
        blockers: currIssues.length > 0 ? currIssues : [findingText],
        logPath,
      });
      ops.escalate(ticket.id, `${capReason} Blocking findings: ${findingText}`, ctx.dashboard, ctx.pythonBin, {
        stopReason: "review_limit_reached",
        lastPhase: "review",
        branch: ticket.branch,
        nextAction: briefPath
          ? `Open Decision Brief (${briefPath}) and choose Option A (accept), B (split blocker), or C (1-line hint).`
          : "Inspect remaining Reviewer findings on saved branch and finish manually or re-scope.",
      });
      return { approved: false, decomposed: false };
    }

    pendingReviewerFindings.push(findingText);
    ctx.dashboard.addEvent({
      sliceId: ticket.id,
      level: "challenge",
      headline: `Adversarial Reviewer challenged diff (round ${round})`,
      detail: findingText,
    });
    ctx.dashboard.upsertSlice(ticket.id, {
      stage: "remediating",
      pmSummary: "Adversarial Reviewer caught blocking findings — booting fresh Fixer container...",
    });

    const feedback = currIssues.join("\n- ") || postCheckOut.slice(-3000);
    const fixRes = await ops.runWatched({
      ticket,
      cycle,
      phase: "fix",
      name: `Fixer ${ticket.id}`,
      promptFile: "./.sandcastle/fix-prompt.md",
      promptArgs: {
        TICKET_ID: ticket.id,
        TICKET_TITLE: ticket.title,
        BRANCH: ticket.branch,
        FAILURE_SOURCE: `Adversarial Reviewer (round ${round})`,
        FAILURE_DETAILS: `- ${feedback}`,
      },
      startedAtMs,
      logPath,
      recordPostMetrics: false,
      ctx,
    });
    if (!fixRes.ok) {
      const outcome = fixRes.decomposed ? "split" : "escalated";
      const unresolved = pendingReviewerFindings.splice(0);
      for (const prev of unresolved) {
        ctx.dashboard.recordChallenge(ticket.id, { source: "reviewer", finding: prev, outcome });
      }
      if (!fixRes.decomposed && unresolved.length > 0) {
        const priorSummary = ctx.dashboard.getState().slices.find((s) => s.id === ticket.id)?.pmSummary ?? "";
        const handoff = `${priorSummary ? `${priorSummary} | ` : ""}Unresolved Reviewer finding(s): ${unresolved.join("; ")}`;
        ops.escalate(ticket.id, handoff, ctx.dashboard, ctx.pythonBin, {
          stopReason: "watchdog_limit_reached",
          lastPhase: "fix",
          branch: ticket.branch,
          nextAction: "Inspect saved branch checkpoint and unresolved Reviewer findings.",
        });
      }
      return { approved: false, decomposed: fixRes.decomposed };
    }
    if (fixRes.softDiffWarning !== undefined) {
      currentSoftWarning = fixRes.softDiffWarning;
    }
  }

  return { approved: false, decomposed: false };
}
