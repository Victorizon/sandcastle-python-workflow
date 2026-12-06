import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import {
  applyPrototypeHandoff,
  classifyVariantOutcome,
  extractExplorerSummaryFromLog,
  formatPrototypePreview,
  isSessionCaptureError,
  previewPrototypeHandoff,
} from "./prototype-handoff.js";

function git(args: readonly string[], cwd: string): string {
  return execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  }).trim();
}

let templateRepoDir: string | null = null;

before(() => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "sandcastle-handoff-template-"));
  git(["init", "-b", "main"], dir);
  git(["config", "user.email", "test@example.com"], dir);
  git(["config", "user.name", "Test User"], dir);
  writeFileSync(path.join(dir, "parser.py"), "def parse(x: str) -> str:\n    return x\n", "utf8");
  git(["add", "parser.py"], dir);
  git(["commit", "-m", "chore: baseline"], dir);
  templateRepoDir = dir;
});

after(() => {
  if (templateRepoDir) {
    rmSync(templateRepoDir, { recursive: true, force: true });
    templateRepoDir = null;
  }
});

function initRepo(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "sandcastle-handoff-test-"));
  if (templateRepoDir) {
    cpSync(templateRepoDir, dir, { recursive: true });
    return dir;
  }
  git(["init", "-b", "main"], dir);
  git(["config", "user.email", "test@example.com"], dir);
  git(["config", "user.name", "Test User"], dir);
  writeFileSync(path.join(dir, "parser.py"), "def parse(x: str) -> str:\n    return x\n", "utf8");
  git(["add", "parser.py"], dir);
  git(["commit", "-m", "chore: baseline"], dir);
  return dir;
}

test("PR #65 Scenarios 1 & 4: stages prototype commit, preserves refs, records provenance, and reuses receipt idempotently", () => {
  const repo = initRepo();
  try {
    const baseSha = git(["rev-parse", "main"], repo);

    // Paused slice branch with an earlier failed candidate
    git(["checkout", "-b", "sandcastle/feat/01"], repo);
    writeFileSync(path.join(repo, "parser.py"), "def parse(x: str) -> str:\n    return x.lower()\n", "utf8");
    git(["add", "parser.py"], repo);
    git(["commit", "-m", "RALPH: earlier candidate"], repo);
    const oldSliceSha = git(["rev-parse", "HEAD"], repo);

    // Prototype variant branch with a clean solution
    git(["checkout", "main"], repo);
    git(["checkout", "-b", "prototype/feat-01-a"], repo);
    writeFileSync(path.join(repo, "parser.py"), "def parse(x: str) -> str:\n    return x.strip()\n", "utf8");
    git(["add", "parser.py"], repo);
    git(["commit", "-m", "PROTOTYPE(A): clean strip parser"], repo);
    const protoSha = git(["rev-parse", "HEAD"], repo);
    git(["checkout", "main"], repo);

    // Preview does not mutate any refs
    const preview = previewPrototypeHandoff({
      repoDir: repo,
      targetTicketId: "feat/01",
      sourceBranch: "prototype/feat-01-a",
      reportPath: ".sandcastle/logs/prototype-feat-01.md",
    });
    assert.equal(preview.sourceSha, protoSha);
    assert.equal(preview.previousCandidateSha, oldSliceSha);
    assert.equal(preview.integrationBaseSha, baseSha);
    assert.match(formatPrototypePreview(preview, "goal-w1-feat-01"), /--expected-base/u);

    // Apply handoff
    const applied = applyPrototypeHandoff({
      repoDir: repo,
      targetTicketId: "feat/01",
      sourceBranch: "prototype/feat-01-a",
      reportPath: ".sandcastle/logs/prototype-feat-01.md",
      expectedBaseSha: baseSha,
      expectedSourceSha: protoSha,
      expectedTargetSha: oldSliceSha,
    });
    assert.equal(applied.ok, true);
    if (!applied.ok) return;
    assert.equal(applied.reused, false);
    assert.equal(applied.receipt.queuedPhase, "verify");
    assert.ok(applied.receipt.backupRef);
    assert.equal(git(["rev-parse", applied.receipt.backupRef], repo), oldSliceSha);
    assert.equal(git(["rev-parse", "prototype/feat-01-a"], repo), protoSha);
    assert.equal(git(["rev-parse", "sandcastle/feat/01"], repo), applied.receipt.stagedCandidateSha);
    assert.equal(git(["rev-parse", "main"], repo), baseSha);
    assert.equal(existsSync(applied.receipt.receiptPath), true);

    // Commit message records provenance trailers
    const commitMsg = git(["log", "-1", "--format=%B", applied.receipt.stagedCandidateSha], repo);
    assert.match(commitMsg, new RegExp(`Prototype-Source-Sha: ${protoSha}`, "u"));
    assert.match(commitMsg, /Prototype-Source-Branch: prototype\/feat-01-a/u);
    assert.match(commitMsg, /Prototype-Report: \.sandcastle\/logs\/prototype-feat-01\.md/u);

    // Scenario 4: Repeat apply on reconnect reuses receipt without duplicating commits
    const repeated = applyPrototypeHandoff({
      repoDir: repo,
      targetTicketId: "feat/01",
      sourceBranch: "prototype/feat-01-a",
      reportPath: ".sandcastle/logs/prototype-feat-01.md",
      expectedBaseSha: baseSha,
      expectedSourceSha: protoSha,
    });
    assert.equal(repeated.ok, true);
    if (!repeated.ok) return;
    assert.equal(repeated.reused, true);
    assert.equal(repeated.receipt.stagedCandidateSha, applied.receipt.stagedCandidateSha);
    assert.equal(
      JSON.parse(readFileSync(applied.receipt.receiptPath, "utf8")).stagedCandidateSha,
      applied.receipt.stagedCandidateSha,
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("PR #65 Scenario 3: rejects stale base/target refs and preserves both refs cleanly on cherry-pick conflict", () => {
  const repo = initRepo();
  try {
    const baseSha = git(["rev-parse", "main"], repo);

    // Prototype branch modifies parser.py
    git(["checkout", "-b", "prototype/feat-02-b"], repo);
    writeFileSync(path.join(repo, "parser.py"), "def parse(x: str) -> str:\n    return x.upper()\n", "utf8");
    git(["add", "parser.py"], repo);
    git(["commit", "-m", "PROTOTYPE(B): uppercase"], repo);
    const protoSha = git(["rev-parse", "HEAD"], repo);

    // Advance main with a conflicting edit to parser.py
    git(["checkout", "main"], repo);
    writeFileSync(path.join(repo, "parser.py"), "def parse(x: str) -> str:\n    return x.title()\n", "utf8");
    git(["add", "parser.py"], repo);
    git(["commit", "-m", "feat: conflicting main change"], repo);
    const newMainSha = git(["rev-parse", "main"], repo);

    // 1. Stale base ref rejected before mutating anything
    const stale = applyPrototypeHandoff({
      repoDir: repo,
      targetTicketId: "feat/02",
      sourceBranch: "prototype/feat-02-b",
      expectedBaseSha: baseSha,
      expectedSourceSha: protoSha,
    });
    assert.equal(stale.ok, false);
    if (stale.ok) return;
    assert.equal(stale.reason, "stale_ref");

    // 2. Fresh base ref hits real cherry-pick conflict -> fails closed, preserves both refs
    const conflict = applyPrototypeHandoff({
      repoDir: repo,
      targetTicketId: "feat/02",
      sourceBranch: "prototype/feat-02-b",
      expectedBaseSha: newMainSha,
      expectedSourceSha: protoSha,
    });
    assert.equal(conflict.ok, false);
    if (conflict.ok) return;
    assert.equal(conflict.reason, "conflict");
    assert.ok(conflict.conflictedFiles?.includes("parser.py"));
    assert.equal(git(["rev-parse", "prototype/feat-02-b"], repo), protoSha);
    assert.equal(git(["rev-parse", "main"], repo), newMainSha);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("PR #65: supports promoting a prototype variant from a separate local checkout (--source-repo)", () => {
  const mainRepo = initRepo();
  const separateCheckout = mkdtempSync(path.join(os.tmpdir(), "sandcastle-proto-checkout-"));
  try {
    cpSync(mainRepo, separateCheckout, { recursive: true });
    git(["checkout", "-b", "prototype/ext-a"], separateCheckout);
    writeFileSync(path.join(separateCheckout, "extra.py"), "OK = True\n", "utf8");
    git(["add", "extra.py"], separateCheckout);
    git(["commit", "-m", "PROTOTYPE(A): add extra module"], separateCheckout);
    const extSha = git(["rev-parse", "HEAD"], separateCheckout);

    const applied = applyPrototypeHandoff({
      repoDir: mainRepo,
      sourceRepo: separateCheckout,
      targetTicketId: "feat/03",
      sourceBranch: "prototype/ext-a",
    });
    assert.equal(applied.ok, true);
    if (!applied.ok) return;
    assert.equal(applied.receipt.sourceSha, extSha);
    assert.equal(git(["rev-parse", "HEAD"], separateCheckout), extSha);
    assert.equal(git(["show", `${applied.receipt.stagedCandidateSha}:extra.py`], mainRepo), "OK = True");
  } finally {
    rmSync(mainRepo, { recursive: true, force: true });
    rmSync(separateCheckout, { recursive: true, force: true });
  }
});

test("Issue #69: detects Docker WSL2 SessionCaptureError, preserves Explorer log, and decouples branch commits from transcript export", () => {
  const sessionErr = new Error(
    "SessionCaptureError: mount /tmp/x:/proc/self/fd/12, flags: 0x5000: no such file or directory",
  );
  assert.equal(isSessionCaptureError(sessionErr), true);
  assert.equal(isSessionCaptureError(new Error("Normal syntax failure")), false);

  assert.match(extractExplorerSummaryFromLog("  Seam A -> Seam B  "), /Seam A -> Seam B/u);
  assert.match(extractExplorerSummaryFromLog("   "), /no log text captured/u);

  // Committed branch + SessionCaptureError => branch preserved, session marked session_export_failed (NOT stopped_early)
  const committedButExportFailed = classifyVariantOutcome({
    hasCommit: true,
    commitSha: "abc1234",
    error: sessionErr,
  });
  assert.equal(committedButExportFailed.hasCommit, true);
  assert.equal(committedButExportFailed.commitSha, "abc1234");
  assert.equal(committedButExportFailed.sessionStatus, "session_export_failed");

  // Non-session error => stopped_early
  const realStop = classifyVariantOutcome({
    hasCommit: false,
    commitSha: null,
    error: new Error("Drift watchdog aborted"),
  });
  assert.equal(realStop.sessionStatus, "stopped_early");
});

test("P1 regression: prototype handoff normalizes uppercase/dotted ticket branches and preserves multi-commit ranges", () => {
  const repoDir = initRepo();
  try {
    git(["checkout", "-b", "prototype/multi-a"], repoDir);
    writeFileSync(path.join(repoDir, "step1.py"), "STEP_1 = True\n", "utf8");
    git(["add", "step1.py"], repoDir);
    git(["commit", "-m", "PROTOTYPE(A): commit 1"], repoDir);
    writeFileSync(path.join(repoDir, "step2.py"), "STEP_2 = True\n", "utf8");
    git(["add", "step2.py"], repoDir);
    git(["commit", "-m", "PROTOTYPE(A): commit 2"], repoDir);
    git(["checkout", "main"], repoDir);

    const preview = previewPrototypeHandoff({
      repoDir,
      targetTicketId: "FEAT/01.1",
      sourceBranch: "prototype/multi-a",
    });
    assert.equal(preview.targetBranch, "sandcastle/feat/01-1");
    assert.match(preview.diffStat, /step1\.py/u);
    assert.match(preview.diffStat, /step2\.py/u);

    const applied = applyPrototypeHandoff({
      repoDir,
      targetTicketId: "FEAT/01.1",
      sourceBranch: "prototype/multi-a",
    });
    assert.equal(applied.ok, true);
    if (!applied.ok) return;
    assert.equal(git(["show", `${applied.receipt.stagedCandidateSha}:step1.py`], repoDir), "STEP_1 = True");
    assert.equal(git(["show", `${applied.receipt.stagedCandidateSha}:step2.py`], repoDir), "STEP_2 = True");
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});
