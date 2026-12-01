/**
 * Deep module owning post-slice batch merging, host-side deterministic verification,
 * multi-branch cross-slice auditing, atomic rollback on failure, and end-of-run PM reporting.
 */

import { execFileSync } from "node:child_process";
import * as sandcastle from "@ai-hero/sandcastle";
import { createAgent, createDockerSandbox } from "./agent-factory.js";
import { formatPowEvidenceForReviewer, runMergeProofOfWork } from "./pow-verifier.js";
import { rollbackToCommitClean } from "./preflight.js";
import { withTransientRetry } from "./resilience.js";
import {
  type PlannedTicket,
  type SliceRuntimeContext,
  escalateTicketToHuman,
  parseVerdict,
} from "./slice-container.js";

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
    const mergeReview = await withTransientRetry(
      () =>
        sandcastle.run({
          sandbox: createDockerSandbox(ctx.imageName),
          name: "Post-Merge Cross-Slice Auditor",
          agent: createAgent("high"),
          logging: ctx.tracer.sandboxLogging(cycle, "post_merge_audit"),
          prompt: [
            `Inspect the combined multi-branch merge diff (\`git diff ${preMergeSha}..HEAD\`) for tickets:`,
            ...readyToMerge.map((t) => `- ${t.id}: ${t.title}`),
            `Cross-Slice Proof-of-Work Evidence:\n${powEvidence}`,
            `Check ONLY whether merging these branches dropped, contradicted, or weakened any behavior from either ticket.`,
            `Do NOT edit files. Output JSON inside <verdict> tags: {"approved": true|false, "severity": "none"|"minor"|"blocking", "summary": "...", "blockingIssues": []}`,
            `Then output <promise>COMPLETE</promise>.`,
          ].join("\n"),
          maxIterations: 1,
        }),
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

  // Optional multi-branch cross-slice PoW + Auditor
  let multiMergeConflictIssue: string | null = null;
  if (hostCheckPassed && readyToMerge.length >= 2) {
    const mergePow = await ops.runMergePow({
      imageName: ctx.imageName,
      preMergeSha,
      tickets: [...readyToMerge],
      cycle,
      tracer: ctx.tracer,
    });
    const tAudit = performance.now();
    const auditStdout = await ops.runCrossSliceAudit(
      preMergeSha,
      readyToMerge,
      formatPowEvidenceForReviewer(mergePow),
      cycle,
      ctx,
    );
    const mergeVerdict = parseVerdict(auditStdout);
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
