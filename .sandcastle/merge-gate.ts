/**
 * Deep module owning post-slice batch merging, host-side deterministic verification,
 * multi-branch cross-slice auditing, atomic rollback on failure, and end-of-run PM reporting.
 */

import { execFileSync } from "node:child_process";
import * as sandcastle from "@ai-hero/sandcastle";
import { createAgent, createDockerSandbox } from "./agent-factory.js";
import { formatPowEvidenceForReviewer, runMergeProofOfWork } from "./pow-verifier.js";
import { commitScratchState, rollbackToCommitClean } from "./preflight.js";
import { withTransientRetry } from "./resilience.js";
import {
  type PlannedTicket,
  type SliceRuntimeContext,
  escalateTicketToHuman,
  parseVerdict,
} from "./slice-container.js";
import { cleanupReviewWorktreeAndBranch } from "./slice-review.js";

async function runLlmMerger(
  readyToMerge: readonly PlannedTicket[],
  cycle: number,
  ctx: SliceRuntimeContext,
): Promise<void> {
  await sandcastle.run({
    sandbox: createDockerSandbox(ctx.imageName),
    name: "Merger",
    branchStrategy: { type: "head" },
    maxIterations: 4,
    agent: createAgent("medium"),
    logging: ctx.tracer.sandboxLogging(cycle, "merge"),
    promptFile: "./.sandcastle/merge-prompt.md",
    promptArgs: {
      BRANCHES: readyToMerge.map((t) => `- ${t.branch}`).join("\n"),
      TICKETS: readyToMerge.map((t) => `- ${t.id}: ${t.title}`).join("\n"),
    },
  });
}

/**
 * Deterministic host-side fast-path for clean branch merges:
 * merges each approved branch sequentially, resolves tickets in `local_tracker.py`,
 * and commits `.scratch/` updates. On any conflict or hook failure, aborts and
 * atomically rolls back to `preMergeSha` so the caller can fall back to the LLM Merger.
 */
export function tryHostMergeBatch(
  readyToMerge: readonly PlannedTicket[],
  pythonBin: string,
  cwd = process.cwd(),
): { readonly ok: boolean; readonly error?: string } {
  const preMergeSha = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  }).trim();
  try {
    for (const t of readyToMerge) {
      execFileSync("git", ["merge", t.branch, "--no-edit"], { cwd, stdio: "pipe" });
    }
    for (const t of readyToMerge) {
      execFileSync(
        pythonBin,
        ["scripts/local_tracker.py", "resolve", t.id, "--summary", `Merged ${t.branch} into main`],
        { cwd, stdio: "pipe" },
      );
    }
    commitScratchState("RALPH: Merge and resolve batch", cwd);
    return { ok: true };
  } catch (err) {
    try {
      execFileSync("git", ["merge", "--abort"], { cwd, stdio: "ignore" });
    } catch {
      /* no active merge to abort */
    }
    rollbackToCommitClean(preMergeSha, cwd);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function tryGitOutput(args: readonly string[]): string {
  try {
    return execFileSync("git", [...args], { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
  } catch {
    return "";
  }
}

function loadStrippedTicketSpec(ticketId: string, pythonBin: string): string {
  try {
    const raw = execFileSync(pythonBin, ["scripts/local_tracker.py", "view", ticketId], {
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
    });
    return (raw.split(/\r?\n(?:===\s*PARENT SPEC|---\s*\r?\n#\s*Feature Spec)/iu)[0] ?? raw).trim();
  } catch {
    return "(ticket spec unavailable)";
  }
}

function buildCrossSliceAuditPrompt(
  preMergeSha: string,
  readyToMerge: readonly PlannedTicket[],
  powEvidence: string,
  pythonBin: string,
): string {
  const diffStat = tryGitOutput(["diff", "--stat", `${preMergeSha}..HEAD`]) || "(diff stat unavailable)";
  const rawDiff = tryGitOutput(["diff", `${preMergeSha}..HEAD`, "--", "src", "tests"]);
  const maxDiffChars = 14_000;
  const boundedDiff =
    rawDiff.length > maxDiffChars
      ? `${rawDiff.slice(0, maxDiffChars)}\n... (truncated; run \`git diff ${preMergeSha}..HEAD -- src tests\` if needed)`
      : rawDiff || "(no src/tests diff)";
  const specs = readyToMerge
    .map((t) => `### ${t.id}: ${t.title}\n${loadStrippedTicketSpec(t.id, pythonBin)}`)
    .join("\n\n");

  return [
    `Inspect the combined multi-branch merge diff (\`${preMergeSha}..HEAD\`) for tickets:`,
    ...readyToMerge.map((t) => `- ${t.id}: ${t.title}`),
    "",
    `<host-verification>`,
    `host_check ALREADY PASSED on HEAD:`,
    `- python scripts/check.py (all 6 gates) PASSED`,
    `- python scripts/test_guard.py --base ${preMergeSha} PASSED`,
    `- python scripts/adversarial_scan.py --base ${preMergeSha} PASSED`,
    `Do NOT re-run scripts/check.py or pytest unless needed for a single targeted probe.`,
    `If the injected diff, ticket specs, and PoW evidence suffice, emit <verdict> immediately with 0 tool calls.`,
    `</host-verification>`,
    "",
    `<diff-stat>\n${diffStat}\n</diff-stat>`,
    `<combined-diff>\n${boundedDiff}\n</combined-diff>`,
    `<ticket-specs>\n${specs}\n</ticket-specs>`,
    `Cross-Slice Proof-of-Work Evidence:\n${powEvidence}`,
    `Check ONLY whether merging these branches dropped, contradicted, or weakened any behavior from either ticket.`,
    `Do NOT edit files. Output JSON inside <verdict> tags: {"approved": true|false, "severity": "none"|"minor"|"blocking", "summary": "...", "blockingIssues": []}`,
    `Then output <promise>COMPLETE</promise>.`,
  ].join("\n");
}

export interface MergeGateOps {
  readonly getHeadSha: () => string;
  readonly runMerger: (readyToMerge: readonly PlannedTicket[], cycle: number, ctx: SliceRuntimeContext) => Promise<void>;
  readonly runHostChecks: (preMergeSha: string, pythonBin: string) => boolean;
  readonly runMergePow: typeof runMergeProofOfWork;
  readonly runCrossSliceAudit: (
    preMergeSha: string,
    readyToMerge: readonly PlannedTicket[],
    powEvidence: string,
    cycle: number,
    ctx: SliceRuntimeContext,
  ) => Promise<string>;
  readonly rollback: (sha: string) => void;
  readonly escalate: typeof escalateTicketToHuman;
}

const DEFAULT_MERGE_OPS: MergeGateOps = {
  getHeadSha: () => execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
  runMerger: async (readyToMerge, cycle, ctx) => {
    const hostMerge = tryHostMergeBatch(readyToMerge, ctx.pythonBin);
    if (hostMerge.ok) {
      console.log(`  [MERGE] Fast-path host merge succeeded for ${readyToMerge.map((t) => t.id).join(", ")}`);
      return;
    }
    console.warn(
      `  [MERGE] Host fast-path failed (${hostMerge.error ?? "unknown"}) — falling back to LLM Merger container.`,
    );
    await runLlmMerger(readyToMerge, cycle, ctx);
  },
  runHostChecks: (preMergeSha, pythonBin) => {
    try {
      execFileSync(pythonBin, ["scripts/check.py"], { stdio: "inherit" });
      execFileSync(pythonBin, ["scripts/test_guard.py", "--base", preMergeSha], { stdio: "inherit" });
      execFileSync(pythonBin, ["scripts/adversarial_scan.py", "--base", preMergeSha], { stdio: "inherit" });
      return true;
    } catch {
      return false;
    }
  },
  runMergePow: runMergeProofOfWork,
  runCrossSliceAudit: async (preMergeSha, readyToMerge, powEvidence, cycle, ctx) => {
    const prompt = buildCrossSliceAuditPrompt(preMergeSha, readyToMerge, powEvidence, ctx.pythonBin);
    const mergeReview = await withTransientRetry(
      async () => {
        const auditBranch = `sandcastle-audit/c${cycle}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        let auditWorktreePath: string | null = null;
        try {
          await using auditSandbox = await sandcastle.createSandbox({
            sandbox: createDockerSandbox(ctx.imageName),
            branch: auditBranch,
            baseBranch: "HEAD",
          });
          auditWorktreePath = auditSandbox.worktreePath;
          return await auditSandbox.run({
            name: "Post-Merge Cross-Slice Auditor",
            agent: createAgent("high"),
            logging: ctx.tracer.sandboxLogging(
              cycle,
              "post_merge_audit",
              powEvidence.includes("Status: defect_found") ? "pow-followup" : undefined,
            ),
            prompt,
            maxIterations: 1,
          });
        } finally {
          cleanupReviewWorktreeAndBranch(auditWorktreePath, auditBranch);
        }
      },
      { label: "Post-Merge Cross-Slice Auditor" },
    );
    return mergeReview.stdout;
  },
  rollback: rollbackToCommitClean,
  escalate: escalateTicketToHuman,
};

export interface MergeGateResult {
  readonly ok: boolean;
  readonly shippedIds: readonly string[];
  readonly blockedIds: readonly string[];
  readonly summary: string;
  readonly verifiedHeadSha?: string;
}

export async function mergeAndVerifyBatch(
  readyToMerge: readonly PlannedTicket[],
  cycle: number,
  ctx: SliceRuntimeContext,
  ops: MergeGateOps = DEFAULT_MERGE_OPS,
): Promise<MergeGateResult> {
  const preMergeSha = ops.getHeadSha();
  const tMerge = performance.now();
  try {
    await ops.runMerger(readyToMerge, cycle, ctx);
  } catch (mergeErr) {
    ops.rollback(preMergeSha);
    ctx.tracer.recordSpan({
      cycle,
      phase: "merge",
      outcome: "rollback",
      durationMs: performance.now() - tMerge,
      detail: `Merger crashed; rolled back to ${preMergeSha.slice(0, 7)}`,
    });
    throw mergeErr;
  }
  ctx.tracer.recordSpan({
    cycle,
    phase: "merge",
    outcome: "pass",
    durationMs: performance.now() - tMerge,
    detail: readyToMerge.map((t) => t.id).join(", "),
  });

  // Deterministic host-side verification after Merger
  const tHost = performance.now();
  const hostCheckPassed = ops.runHostChecks(preMergeSha, ctx.pythonBin);
  ctx.tracer.recordSpan({
    cycle,
    phase: "host_check",
    outcome: hostCheckPassed ? "pass" : "rollback",
    durationMs: performance.now() - tHost,
    detail: hostCheckPassed
      ? "check.py + test_guard + adversarial_scan PASS"
      : "host post-merge gate FAILED",
  });

  // Optional multi-branch cross-slice PoW + Auditor (parallel in isolated audit worktree)
  let multiMergeConflictIssue: string | null = null;
  if (hostCheckPassed && readyToMerge.length >= 2) {
    const tAudit = performance.now();
    try {
      const [mergePow, initialAuditStdout] = await Promise.all([
        ops.runMergePow({
          imageName: ctx.imageName,
          preMergeSha,
          tickets: [...readyToMerge],
          cycle,
          tracer: ctx.tracer,
        }),
        ops.runCrossSliceAudit(
          preMergeSha,
          readyToMerge,
          "(Running Cross-Slice Proof-of-Work in parallel; inspect merged diff and ticket specs first.)",
          cycle,
          ctx,
        ),
      ]);
      let mergeVerdict = parseVerdict(initialAuditStdout);
      if (mergePow?.status === "defect_found" && mergeVerdict?.approved !== false) {
        const followUpStdout = await ops.runCrossSliceAudit(
          preMergeSha,
          readyToMerge,
          formatPowEvidenceForReviewer(mergePow),
          cycle,
          ctx,
        );
        mergeVerdict = parseVerdict(followUpStdout);
      }
      if (!mergeVerdict?.approved) {
        multiMergeConflictIssue =
          mergeVerdict?.blockingIssues.join("; ") ||
          "Post-merge cross-slice auditor flagged a conflict or dropped requirement.";
      }
      ctx.tracer.recordSpan({
        cycle,
        phase: "post_merge_audit",
        outcome: multiMergeConflictIssue ? "rollback" : "pass",
        durationMs: performance.now() - tAudit,
        detail: multiMergeConflictIssue ?? mergeVerdict?.summary ?? "approved",
      });
    } catch (auditErr) {
      try {
        ops.rollback(preMergeSha);
      } catch (rbErr) {
        console.error(`Failed to roll back main to ${preMergeSha} after post-merge audit crash:`, rbErr);
      }
      ctx.tracer.recordSpan({
        cycle,
        phase: "post_merge_audit",
        outcome: "rollback",
        durationMs: performance.now() - tAudit,
        detail: `Post-merge audit crashed; rolled back to ${preMergeSha.slice(0, 7)}`,
      });
      throw auditErr;
    }
  }

  if (!hostCheckPassed || multiMergeConflictIssue !== null) {
    try {
      ops.rollback(preMergeSha);
    } catch (err) {
      console.error(`Failed to roll back main to ${preMergeSha}:`, err);
    }
    const batchReason = multiMergeConflictIssue
      ? `Post-merge cross-slice audit blocked batch (main atomically rolled back to ${preMergeSha.slice(0, 7)}): ${multiMergeConflictIssue}`
      : `Host post-merge \`python scripts/check.py\` FAILED (main atomically rolled back to ${preMergeSha.slice(0, 7)}).`;

    // Smarter post-merge fallback for multi-branch batches: salvage clean solo slice(s) instead of parking all.
    if (readyToMerge.length >= 2) {
      const { shipped, blocked } = await runSoloFallbackMerges({
        readyToMerge,
        preMergeSha,
        auditBlockedBatch: multiMergeConflictIssue !== null,
        cycle,
        ctx,
        ops,
      });
      for (const t of blocked) {
        ops.escalate(
          t.id,
          shipped.length > 0
            ? `${batchReason} Salvaged ${shipped.map((s) => s.id).join(", ")} solo; parked ${t.id} to avoid conflict.`
            : batchReason,
          ctx.pythonBin,
          {
            stopReason: "verification_failed",
            lastPhase: "merge",
            branch: t.branch,
            nextAction: "Rebase saved branch onto updated main and re-run Sandcastle or merge manually.",
          },
        );
      }
      if (shipped.length > 0) {
        return {
          ok: true,
          shippedIds: shipped.map((s) => s.id),
          blockedIds: blocked.map((b) => b.id),
          summary: `Batch clash recovered: shipped ${shipped.length}/${readyToMerge.length} slice(s) solo.`,
          verifiedHeadSha: ops.getHeadSha(),
        };
      }
      return {
        ok: false,
        shippedIds: [],
        blockedIds: readyToMerge.map((t) => t.id),
        summary: `Post-merge verification failed for all ${readyToMerge.length} slices — main atomically rolled back to ${preMergeSha.slice(0, 7)}.`,
      };
    }

    for (const t of readyToMerge) {
      ops.escalate(t.id, batchReason, ctx.pythonBin, {
        stopReason: "verification_failed",
        lastPhase: "merge",
        branch: t.branch,
        nextAction: "Inspect host check.py failure on saved branch before re-merging.",
      });
    }
    return {
      ok: false,
      shippedIds: [],
      blockedIds: readyToMerge.map((t) => t.id),
      summary: `Post-merge verification failed — main atomically rolled back to ${preMergeSha.slice(0, 7)}.`,
    };
  }

  return {
    ok: true,
    shippedIds: readyToMerge.map((t) => t.id),
    blockedIds: [],
    summary: `Merged ${readyToMerge.length} slice(s) into main and verified on host.`,
    verifiedHeadSha: ops.getHeadSha(),
  };
}

async function runSoloFallbackMerges(params: {
  readonly readyToMerge: readonly PlannedTicket[];
  readonly preMergeSha: string;
  readonly auditBlockedBatch: boolean;
  readonly cycle: number;
  readonly ctx: SliceRuntimeContext;
  readonly ops: MergeGateOps;
}): Promise<{ shipped: PlannedTicket[]; blocked: PlannedTicket[] }> {
  const { readyToMerge, preMergeSha, auditBlockedBatch, cycle, ctx, ops } = params;
  const shipped: PlannedTicket[] = [];
  const blocked: PlannedTicket[] = [];
  let currentHead = preMergeSha;

  for (const ticket of readyToMerge) {
    // When Cross-Slice Auditor blocked combining these branches, salvage at most 1 solo slice
    // so we never re-combine the conflicting pair without re-auditing.
    if (auditBlockedBatch && shipped.length >= 1) {
      blocked.push(ticket);
      continue;
    }
    try {
      await ops.runMerger([ticket], cycle, ctx);
    } catch {
      try {
        ops.rollback(currentHead);
      } catch (rbErr) {
        console.error(`Solo fallback rollback failed for ${ticket.id}:`, rbErr);
      }
      blocked.push(ticket);
      continue;
    }
    const soloOk = ops.runHostChecks(currentHead, ctx.pythonBin);
    if (soloOk) {
      shipped.push(ticket);
      currentHead = ops.getHeadSha();
    } else {
      try {
        ops.rollback(currentHead);
      } catch (rbErr) {
        console.error(`Solo fallback rollback failed for ${ticket.id}:`, rbErr);
      }
      blocked.push(ticket);
    }
  }
  return { shipped, blocked };
}
