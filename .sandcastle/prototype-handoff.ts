/**
 * Deterministic Git Prototype Promotion Handoff (`.sandcastle/prototype-handoff.ts`).
 *
 * Promotes a selected `[P]` prototype variant commit onto an existing Temporal slice branch
 * safely, atomically, and idempotently:
 *   - Preserves the original prototype workspace & branch untouched
 *   - Supports selecting a variant from a separate local checkout (`sourceRepo`)
 *   - Backs up the paused slice's previous candidate under `refs/sandcastle/backups/...`
 *   - Rejects stale previews if base, source, or target refs moved
 *   - Uses an isolated temp worktree so the operator's working tree stays clean
 *   - Records provenance trailers (`Prototype-Source-Branch`, `Prototype-Source-Sha`, `Prototype-Report`)
 *   - Writes an idempotent JSON handoff receipt under `.sandcastle/logs/handoffs/`
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export interface PrototypeHandoffPreview {
  readonly handoffKey: string;
  readonly sourceRepo: string;
  readonly sourceBranch: string;
  readonly sourceSha: string;
  readonly targetTicketId: string;
  readonly targetBranch: string;
  readonly previousCandidateSha: string | null;
  readonly integrationBranch: string;
  readonly integrationBaseSha: string;
  readonly diffStat: string;
  readonly reportPath?: string;
}

export interface PrototypeHandoffReceipt {
  readonly handoffKey: string;
  readonly createdAt: string;
  readonly targetTicketId: string;
  readonly targetBranch: string;
  readonly sourceRepo: string;
  readonly sourceBranch: string;
  readonly sourceSha: string;
  readonly integrationBranch: string;
  readonly integrationBaseSha: string;
  readonly previousCandidateSha: string | null;
  readonly backupRef: string | null;
  readonly stagedCandidateSha: string;
  readonly queuedPhase: "verify";
  readonly reportPath?: string;
  readonly receiptPath: string;
}

export interface PrototypeHandoffOptions {
  readonly targetTicketId: string;
  readonly sourceBranch: string;
  readonly sourceSha?: string;
  readonly sourceRepo?: string;
  readonly targetBranch?: string;
  readonly integrationBranch?: string;
  readonly reportPath?: string;
  readonly repoDir?: string;
  readonly expectedBaseSha?: string;
  readonly expectedSourceSha?: string;
  readonly expectedTargetSha?: string | null;
}

export type PrototypeHandoffApplyResult =
  | { readonly ok: true; readonly reused: boolean; readonly receipt: PrototypeHandoffReceipt }
  | {
      readonly ok: false;
      readonly reason: "stale_ref" | "conflict" | "invalid_ref";
      readonly message: string;
      readonly conflictedFiles?: readonly string[];
    };

function git(args: readonly string[], cwd: string): string {
  return execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  }).trim();
}

function tryGit(args: readonly string[], cwd: string): string | null {
  try {
    return git(args, cwd);
  } catch {
    return null;
  }
}

function slugify(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/gu, "-").replace(/^-+|-+$/gu, "") || "slice";
}

function defaultTargetBranch(ticketId: string): string {
  return `sandcastle/${ticketId.toLowerCase().replaceAll(/[^a-z0-9/_-]+/gu, "-")}`;
}

function makeHandoffKey(ticketId: string, sourceSha: string, integrationBaseSha: string): string {
  return `${ticketId}@${sourceSha.slice(0, 12)}->${integrationBaseSha.slice(0, 12)}`;
}

function resolveSourceCommit(params: {
  readonly repoDir: string;
  readonly sourceRepo: string;
  readonly sourceBranch: string;
  readonly sourceSha?: string;
  readonly ticketSlug: string;
}): { readonly sha: string; readonly localRef: string } {
  const sameRepo = path.resolve(params.sourceRepo) === path.resolve(params.repoDir);
  if (sameRepo) {
    const refSpec = params.sourceSha ?? params.sourceBranch;
    const sha = tryGit(["rev-parse", "--verify", `${refSpec}^{commit}`], params.repoDir);
    if (!sha) {
      throw new Error(`Source commit '${refSpec}' not found in ${params.repoDir}.`);
    }
    return { sha, localRef: sha };
  }

  const stageRef = `refs/sandcastle/prototype-stage/${params.ticketSlug}`;
  const refSpec = params.sourceSha ?? params.sourceBranch;
  const resolvedRemoteSha = tryGit(["rev-parse", "--verify", `${refSpec}^{commit}`], params.sourceRepo);
  if (!resolvedRemoteSha) {
    throw new Error(`Source commit '${refSpec}' not found in separate checkout ${params.sourceRepo}.`);
  }
  git(["fetch", "--no-tags", params.sourceRepo, `${resolvedRemoteSha}:${stageRef}`], params.repoDir);
  return { sha: resolvedRemoteSha, localRef: stageRef };
}

export function previewPrototypeHandoff(opts: PrototypeHandoffOptions): PrototypeHandoffPreview {
  const repoDir = path.resolve(opts.repoDir ?? process.cwd());
  const sourceRepo = path.resolve(opts.sourceRepo ?? repoDir);
  const integrationBranch = opts.integrationBranch ?? "main";
  const targetBranch = opts.targetBranch ?? defaultTargetBranch(opts.targetTicketId);
  const ticketSlug = slugify(opts.targetTicketId);

  const integrationBaseSha = tryGit(["rev-parse", "--verify", `${integrationBranch}^{commit}`], repoDir);
  if (!integrationBaseSha) {
    throw new Error(`Integration branch '${integrationBranch}' not found in ${repoDir}.`);
  }
  const { sha: sourceSha } = resolveSourceCommit({
    repoDir,
    sourceRepo,
    sourceBranch: opts.sourceBranch,
    sourceSha: opts.sourceSha,
    ticketSlug,
  });
  const previousCandidateSha = tryGit(["rev-parse", "--verify", `refs/heads/${targetBranch}^{commit}`], repoDir);
  const diffStat =
    tryGit(["diff", "--stat", `${integrationBaseSha}..${sourceSha}`], repoDir) ??
    tryGit(["show", "--stat", "--format=", sourceSha], repoDir) ??
    "(no diff stat)";

  return {
    handoffKey: makeHandoffKey(opts.targetTicketId, sourceSha, integrationBaseSha),
    sourceRepo,
    sourceBranch: opts.sourceBranch,
    sourceSha,
    targetTicketId: opts.targetTicketId,
    targetBranch,
    previousCandidateSha,
    integrationBranch,
    integrationBaseSha,
    diffStat,
    reportPath: opts.reportPath,
  };
}

function readExistingReceipt(receiptPath: string): PrototypeHandoffReceipt | null {
  if (!existsSync(receiptPath)) return null;
  try {
    return JSON.parse(readFileSync(receiptPath, "utf8")) as PrototypeHandoffReceipt;
  } catch {
    return null;
  }
}

export function applyPrototypeHandoff(opts: PrototypeHandoffOptions): PrototypeHandoffApplyResult {
  const repoDir = path.resolve(opts.repoDir ?? process.cwd());
  let preview: PrototypeHandoffPreview;
  try {
    preview = previewPrototypeHandoff(opts);
  } catch (err) {
    return {
      ok: false,
      reason: "invalid_ref",
      message: err instanceof Error ? err.message : String(err),
    };
  }

  // 1. Stale-selection guard: reject if base, source, or target drifted since preview
  if (opts.expectedBaseSha && !preview.integrationBaseSha.startsWith(opts.expectedBaseSha)) {
    return {
      ok: false,
      reason: "stale_ref",
      message: `Integration base moved (${opts.expectedBaseSha} -> ${preview.integrationBaseSha.slice(0, 12)}). Re-run preview before applying.`,
    };
  }
  if (opts.expectedSourceSha && !preview.sourceSha.startsWith(opts.expectedSourceSha)) {
    return {
      ok: false,
      reason: "stale_ref",
      message: `Prototype source SHA moved (${opts.expectedSourceSha} -> ${preview.sourceSha.slice(0, 12)}). Re-run preview before applying.`,
    };
  }
  if (
    opts.expectedTargetSha !== undefined &&
    opts.expectedTargetSha !== null &&
    (!preview.previousCandidateSha || !preview.previousCandidateSha.startsWith(opts.expectedTargetSha))
  ) {
    return {
      ok: false,
      reason: "stale_ref",
      message: `Target slice candidate moved (${opts.expectedTargetSha} -> ${preview.previousCandidateSha?.slice(0, 12) ?? "none"}). Re-run preview before applying.`,
    };
  }

  // 2. Idempotent reuse guard on reconnect / repeated apply
  const ticketSlug = slugify(opts.targetTicketId);
  const handoffsDir = path.join(repoDir, ".sandcastle", "logs", "handoffs");
  const receiptPath = path.join(handoffsDir, `${ticketSlug}.json`);
  const existing = readExistingReceipt(receiptPath);
  if (
    existing &&
    existing.handoffKey === preview.handoffKey &&
    preview.previousCandidateSha === existing.stagedCandidateSha
  ) {
    return { ok: true, reused: true, receipt: existing };
  }

  // 3. Preserve previous slice candidate in an immutable backup ref (never touches prototype branch)
  let backupRef: string | null = null;
  if (preview.previousCandidateSha) {
    backupRef = `refs/sandcastle/backups/${ticketSlug}/${preview.previousCandidateSha.slice(0, 12)}`;
    git(["update-ref", backupRef, preview.previousCandidateSha], repoDir);
  }

  // 4. Stage selected prototype commit range onto integrationBaseSha inside an isolated temporary worktree
  const mergeBase = tryGit(["merge-base", preview.integrationBaseSha, preview.sourceSha], repoDir);
  const cherryPickTarget =
    mergeBase && mergeBase !== preview.sourceSha ? `${mergeBase}..${preview.sourceSha}` : preview.sourceSha;
  const tempWorktree = mkdtempSync(path.join(os.tmpdir(), "sandcastle-handoff-"));
  try {
    git(["worktree", "add", "--detach", tempWorktree, preview.integrationBaseSha], repoDir);
    try {
      git(["cherry-pick", "--no-commit", cherryPickTarget], tempWorktree);
    } catch {
      const conflictedOut = tryGit(["diff", "--name-only", "--diff-filter=U"], tempWorktree) ?? "";
      const conflictedFiles = conflictedOut
        .split(/\r?\n/u)
        .map((s) => s.trim())
        .filter(Boolean);
      tryGit(["cherry-pick", "--abort"], tempWorktree);
      return {
        ok: false,
        reason: "conflict",
        conflictedFiles,
        message: [
          `Cherry-pick of ${preview.sourceBranch}@${preview.sourceSha.slice(0, 12)} onto ${preview.integrationBranch}@${preview.integrationBaseSha.slice(0, 12)} conflicted.`,
          conflictedFiles.length > 0 ? `Conflicted files: ${conflictedFiles.join(", ")}` : "",
          `Both original prototype (${preview.sourceBranch}) and previous slice ref (${backupRef ?? preview.targetBranch}) were preserved untouched.`,
        ]
          .filter(Boolean)
          .join(" "),
      };
    }

    const commitLines = [
      `PROTOTYPE-PROMOTE: ${preview.targetTicketId} from ${preview.sourceBranch}`,
      "",
      `Prototype-Source-Branch: ${preview.sourceBranch}`,
      `Prototype-Source-Sha: ${preview.sourceSha}`,
      `Integration-Base-Sha: ${preview.integrationBaseSha}`,
      ...(preview.reportPath ? [`Prototype-Report: ${preview.reportPath}`] : []),
    ];
    git(["commit", "--allow-empty", "-m", commitLines.join("\n")], tempWorktree);
    const stagedCandidateSha = git(["rev-parse", "HEAD"], tempWorktree);

    // Atomically move target slice branch to the newly staged commit
    git(["branch", "-f", preview.targetBranch, stagedCandidateSha], repoDir);

    const receipt: PrototypeHandoffReceipt = {
      handoffKey: preview.handoffKey,
      createdAt: new Date().toISOString(),
      targetTicketId: preview.targetTicketId,
      targetBranch: preview.targetBranch,
      sourceRepo: preview.sourceRepo,
      sourceBranch: preview.sourceBranch,
      sourceSha: preview.sourceSha,
      integrationBranch: preview.integrationBranch,
      integrationBaseSha: preview.integrationBaseSha,
      previousCandidateSha: preview.previousCandidateSha,
      backupRef,
      stagedCandidateSha,
      queuedPhase: "verify",
      reportPath: preview.reportPath,
      receiptPath,
    };
    mkdirSync(handoffsDir, { recursive: true });
    writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, "utf8");
    return { ok: true, reused: false, receipt };
  } finally {
    tryGit(["worktree", "remove", "--force", tempWorktree], repoDir);
    rmSync(tempWorktree, { recursive: true, force: true });
  }
}

export function formatPrototypePreview(p: PrototypeHandoffPreview, sliceWorkflowId?: string): string {
  const wf = sliceWorkflowId ?? "<sliceWorkflowId>";
  const applyCmd = [
    `npm --prefix .sandcastle run temporal:cli -- promote ${wf}`,
    `--ticket ${p.targetTicketId}`,
    `--branch ${p.sourceBranch}`,
    `--expected-base ${p.integrationBaseSha.slice(0, 12)}`,
    `--expected-source-sha ${p.sourceSha.slice(0, 12)}`,
    ...(p.previousCandidateSha ? [`--expected-target-sha ${p.previousCandidateSha.slice(0, 12)}`] : []),
    ...(p.sourceRepo !== process.cwd() ? [`--source-repo "${p.sourceRepo}"`] : []),
    ...(p.reportPath ? [`--report "${p.reportPath}"`] : []),
    "--apply",
  ].join(" ");
  return [
    "=== Prototype Promotion Preview (Dry Run) ===",
    `Source:      ${p.sourceBranch} @ ${p.sourceSha.slice(0, 12)} (${p.sourceRepo})`,
    `Target:      ${p.targetTicketId} -> ${p.targetBranch} (prev: ${p.previousCandidateSha?.slice(0, 12) ?? "none"})`,
    `Base:        ${p.integrationBranch} @ ${p.integrationBaseSha.slice(0, 12)}`,
    ...(p.reportPath ? [`Report:      ${p.reportPath}`] : []),
    "Diff stat:",
    p.diffStat,
    "",
    "To apply and hand off to the running Temporal workflow:",
    `  ${applyCmd}`,
  ].join("\n");
}

export type VariantSessionStatus = "ok" | "session_export_failed" | "stopped_early";

export function isSessionCaptureError(err: unknown): boolean {
  const name = err instanceof Error ? err.name : "";
  const msg = err instanceof Error ? err.message : String(err);
  return /SessionCaptureError|\/proc\/self\/fd|session\s*(capture|export)|docker\s+cp.*(session|rollout|jsonl)/iu.test(
    `${name} ${msg}`,
  );
}

export function extractExplorerSummaryFromLog(logText: string): string {
  const trimmed = logText.trim();
  if (!trimmed) return "(Explorer completed; no log text captured.)";
  return trimmed.length > 4000 ? trimmed.slice(-4000) : trimmed;
}

export function classifyVariantOutcome(params: {
  readonly hasCommit: boolean;
  readonly commitSha: string | null;
  readonly error: unknown;
}): {
  readonly hasCommit: boolean;
  readonly commitSha: string | null;
  readonly sessionStatus: VariantSessionStatus;
} {
  if (!params.error) {
    return { hasCommit: params.hasCommit, commitSha: params.commitSha, sessionStatus: "ok" };
  }
  const sessionStatus: VariantSessionStatus = isSessionCaptureError(params.error)
    ? "session_export_failed"
    : "stopped_early";
  return { hasCommit: params.hasCommit, commitSha: params.commitSha, sessionStatus };
}

export function inspectBranchCommit(
  branch: string,
  repoDir = process.cwd(),
): { readonly hasCommit: boolean; readonly commitSha: string | null } {
  const count = Number(tryGit(["rev-list", "--count", `main..${branch}`], repoDir) ?? "0");
  if (!Number.isFinite(count) || count <= 0) return { hasCommit: false, commitSha: null };
  const sha = tryGit(["rev-parse", "--short", branch], repoDir);
  return { hasCommit: true, commitSha: sha };
}
