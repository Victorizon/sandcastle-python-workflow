/**
 * Real TS <-> Python IPC Contract Tests (`.sandcastle/ipc-contracts.test.ts`).
 *
 * Executes the exact Python CLI commands invoked by `run.ts`, `slice-container.ts`,
 * `temporal-activities.ts`, and `merge-gate.ts` against the real Python scripts (no mocked stdout),
 * verifying JSON schemas, stdin payloads, exit codes, regex parsers, and real git rollback.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import * as sandcastle from "@ai-hero/sandcastle";
import { parseCheckMetrics, parseVerifyReport } from "./dashboard.js";
import { RunTracer } from "./diagnostics.js";
import { mergeAndVerifyBatch, tryHostMergeBatch } from "./merge-gate.js";
import {
  type TrackerTicketSnapshot,
  rollbackToCommitClean,
  validatePlannedTicketsAgainstTracker,
} from "./preflight.js";
import { resolvePythonBin } from "./resilience.js";
import type { PlannedTicket, SliceRuntimeContext } from "./slice-container.js";
import { cleanupReviewWorktreeAndBranch } from "./slice-review.js";
import { withPeriodicHeartbeat } from "./temporal-activities.js";
import { buildTrackerGraphSnapshot } from "./temporal-types.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const PYTHON_BIN = resolvePythonBin(REPO_ROOT);

function initTempTrackerWorkspace(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "sandcastle-ipc-test-"));
  mkdirSync(path.join(dir, "scripts"), { recursive: true });
  mkdirSync(path.join(dir, ".scratch", "demo", "issues"), { recursive: true });
  copyFileSync(
    path.join(REPO_ROOT, "scripts", "local_tracker.py"),
    path.join(dir, "scripts", "local_tracker.py"),
  );
  copyFileSync(
    path.join(REPO_ROOT, "scripts", "tracker_renumber.py"),
    path.join(dir, "scripts", "tracker_renumber.py"),
  );
  writeFileSync(
    path.join(dir, ".scratch", "demo", "issues", "01-parser.md"),
    [
      "# Harden parser edge cases",
      "",
      "**Status:** ready-for-agent",
      "**Blocked by:** None",
      "**Split depth:** 0",
      "",
      "## Acceptance Criteria",
      "- Reject empty payloads cleanly.",
    ].join("\n"),
    "utf8",
  );
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("local_tracker.py IPC contract: check-cycles, list --json, comment, set-status, and stdin split", () => {
  const { dir, cleanup } = initTempTrackerWorkspace();
  try {
    // 1. check-cycles passes on valid DAG
    execFileSync(PYTHON_BIN, ["scripts/local_tracker.py", "check-cycles"], {
      cwd: dir,
      stdio: "pipe",
    });

    // 2. list --status ready-for-agent --json matches TrackerTicketSnapshot + preflight validator
    const listOut = execFileSync(
      PYTHON_BIN,
      ["scripts/local_tracker.py", "list", "--status", "ready-for-agent", "--json"],
      { cwd: dir, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] },
    );
    const snapshots = JSON.parse(listOut) as TrackerTicketSnapshot[];
    assert.equal(snapshots.length, 1);
    assert.equal(snapshots[0]?.id, "demo/01");
    assert.equal(snapshots[0]?.split_depth, 0);

    const validated = validatePlannedTicketsAgainstTracker(
      [{ id: "demo/01", title: "Harden parser edge cases", branch: "sandcastle/demo-1", splitDepth: 99 }],
      snapshots,
    );
    assert.equal(validated.droppedReasons.length, 0);
    assert.equal(validated.valid.length, 1);
    assert.equal(validated.valid[0]?.splitDepth, 0);

    // 3. split --plan-json - accepts SplitPlanSchema JSON shape via stdin
    const splitPayload = {
      reason: "Too many files touched in one slice",
      subtickets: [
        {
          title: "Validate parser input headers",
          what_to_build: "Reject empty and malformed headers",
          acceptance_criteria: ["Empty input returns structured error"],
          blocked_by_indexes: [],
        },
        {
          title: "Normalize parser output records",
          what_to_build: "Emit canonical dict schema",
          acceptance_criteria: ["Normalized keys match schema"],
          blocked_by_indexes: [0],
        },
      ],
    };
    execFileSync(
      PYTHON_BIN,
      ["scripts/local_tracker.py", "split", "demo/01", "--plan-json", "-", "--max-depth", "1"],
      { cwd: dir, input: JSON.stringify(splitPayload), stdio: ["pipe", "pipe", "pipe"] },
    );

    const afterSplitOut = execFileSync(
      PYTHON_BIN,
      ["scripts/local_tracker.py", "list", "--status", "ready-for-agent", "--json"],
      { cwd: dir, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] },
    );
    const afterSplit = JSON.parse(afterSplitOut) as TrackerTicketSnapshot[];
    assert.equal(afterSplit.length, 2);
    assert.ok(afterSplit.every((t) => t.split_depth === 1));
    assert.deepEqual(afterSplit[1]?.open_blockers, [afterSplit[0]!.id]);

    // Verify preflight blocks the dependent second sub-slice until the first is resolved
    const blockedCheck = validatePlannedTicketsAgainstTracker(
      [{ id: afterSplit[1]!.id, title: "Dependent", branch: "sandcastle/demo-3", splitDepth: 1 }],
      afterSplit,
    );
    assert.equal(blockedCheck.valid.length, 0);
    assert.equal(blockedCheck.droppedReasons.length, 1);

    // 4. comment + set-status ready-for-human (exact escalation commands)
    const targetId = afterSplit[0]!.id;
    execFileSync(
      PYTHON_BIN,
      ["scripts/local_tracker.py", "comment", targetId, "--body", "Escalated by contract test"],
      { cwd: dir, stdio: "pipe" },
    );
    execFileSync(
      PYTHON_BIN,
      ["scripts/local_tracker.py", "set-status", targetId, "ready-for-human"],
      { cwd: dir, stdio: "pipe" },
    );
    const humanOut = execFileSync(
      PYTHON_BIN,
      ["scripts/local_tracker.py", "list", "--status", "ready-for-human", "--json"],
      { cwd: dir, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] },
    );
    const humanTickets = JSON.parse(humanOut) as TrackerTicketSnapshot[];
    assert.equal(humanTickets.length, 1);
    assert.equal(humanTickets[0]?.id, targetId);
  } finally {
    cleanup();
  }
});

test("parseCheckMetrics parses real stdout from live test_guard.py and mutation_check.py", () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "sandcastle-check-metrics-"));
  try {
    mkdirSync(path.join(tmpDir, "src", "app", "processors"), { recursive: true });
    mkdirSync(path.join(tmpDir, "tests"), { recursive: true });
    mkdirSync(path.join(tmpDir, "scripts"), { recursive: true });
    writeFileSync(path.join(tmpDir, "src", "app", "__init__.py"), "", "utf8");
    writeFileSync(path.join(tmpDir, "src", "app", "processors", "__init__.py"), "", "utf8");
    writeFileSync(
      path.join(tmpDir, "src", "app", "processors", "sample.py"),
      "def is_even(value: int) -> bool:\n    return value % 2 == 0\n",
      "utf8",
    );
    writeFileSync(
      path.join(tmpDir, "tests", "test_sample.py"),
      [
        "from app.processors.sample import is_even",
        "",
        "",
        "def test_is_even_accepts_even_and_rejects_odd() -> None:",
        "    assert is_even(2) is True",
        "    assert is_even(3) is False",
        "",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      path.join(tmpDir, "pyproject.toml"),
      '[tool.pytest.ini_options]\npythonpath = ["src"]\n',
      "utf8",
    );
    writeFileSync(
      path.join(tmpDir, "scripts", "coverage-baseline.json"),
      '{"min_percent": 100.0}\n',
      "utf8",
    );

    const pytestOut = execFileSync(
      PYTHON_BIN,
      ["-m", "pytest", "--cov=src", "--cov-report=json:.coverage.json", "-q"],
      { cwd: tmpDir, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] },
    );
    const guardOut = execFileSync(
      PYTHON_BIN,
      [
        path.join(REPO_ROOT, "scripts", "test_guard.py"),
        "--root",
        tmpDir,
        "--coverage-json",
        path.join(tmpDir, ".coverage.json"),
      ],
      { cwd: tmpDir, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] },
    );
    const mutOut = execFileSync(
      PYTHON_BIN,
      [
        path.join(REPO_ROOT, "scripts", "mutation_check.py"),
        "--root",
        tmpDir,
        "--workers",
        "1",
        "--skip-baseline",
      ],
      { cwd: tmpDir, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] },
    );

    const out = [pytestOut, guardOut, mutOut].join("\n");
    const metrics = parseCheckMetrics(out);
    assert.equal(metrics.coveragePercent, 100);
    assert.equal(metrics.mutationScore, 100);

    const report = parseVerifyReport(out, "abc1234");
    assert.equal(
      report.verifySummary,
      "check.py PASSED on abc1234 | 1 tests passed | coverage 100.00% | mutation 1/1 killed (100.0%).",
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("parseVerifyReport extracts summary metrics and adversarial scan block", () => {
  const sampleStdout = [
    "17 passed in 1.25s",
    "Coverage floor PASS: 100.00% >= 100.00%.",
    "Mutation score: 30/30 killed (100.0%).",
    "ALL CHECKS PASSED.",
    "=== Deterministic Adversarial Scan ===",
    "[PASS] gitleaks: 0 secrets",
    "[PASS] diff-cover: 100%",
  ].join("\n");
  const full = parseVerifyReport(sampleStdout, "abc1234");
  assert.equal(
    full.verifySummary,
    "check.py PASSED on abc1234 | 17 tests passed | coverage 100.00% | mutation 30/30 killed (100.0%).",
  );
  assert.match(full.adversarialScanReport, /^=== Deterministic Adversarial Scan ===/u);
  assert.match(full.adversarialScanReport, /\[PASS\] diff-cover: 100%/u);

  const partial = parseVerifyReport("ALL CHECKS PASSED.\n", null);
  assert.equal(partial.verifySummary, "check.py PASSED on HEAD");
  assert.equal(partial.adversarialScanReport, "(adversarial scan output unavailable)");

  const blankMut = parseVerifyReport("Coverage floor PASS: NaN%\nMutation score:   \n", null);
  assert.equal(blankMut.verifySummary, "check.py PASSED on HEAD");
  assert.equal(blankMut.verifySummary.includes("| mutation"), false);

  const blankMutWithNextLine = parseVerifyReport("Mutation score:   \nALL CHECKS PASSED.\n", null);
  assert.equal(blankMutWithNextLine.verifySummary, "check.py PASSED on HEAD");
});

test("mergeAndVerifyBatch real git rollback restores HEAD and deletes untracked files", async () => {
  const repoDir = mkdtempSync(path.join(os.tmpdir(), "sandcastle-git-rollback-"));
  const logsDir = mkdtempSync(path.join(os.tmpdir(), "sandcastle-git-logs-"));
  try {
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "pipe" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir, stdio: "pipe" });
    execFileSync("git", ["config", "user.name", "Test Bot"], { cwd: repoDir, stdio: "pipe" });
    writeFileSync(path.join(repoDir, "app.py"), "VALUE = 1\n", "utf8");
    execFileSync("git", ["add", "app.py"], { cwd: repoDir, stdio: "pipe" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "pipe" });

    const preMergeSha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repoDir,
      encoding: "utf8",
    }).trim();

    const tracer = new RunTracer(logsDir, false);
    const ctx: SliceRuntimeContext = { imageName: "test", pythonBin: PYTHON_BIN, tracer };
    const ticket: PlannedTicket = {
      id: "demo#1",
      title: "Bad merge",
      branch: "sandcastle/demo-1",
      splitDepth: 0,
    };

    const res = await mergeAndVerifyBatch([ticket], 1, ctx, {
      getHeadSha: () => preMergeSha,
      runMerger: async () => {
        // Simulate Merger creating a broken commit AND leaving a stray untracked file
        writeFileSync(path.join(repoDir, "app.py"), "VALUE = 999\n", "utf8");
        execFileSync("git", ["add", "app.py"], { cwd: repoDir, stdio: "pipe" });
        execFileSync("git", ["commit", "-m", "bad merge"], { cwd: repoDir, stdio: "pipe" });
        writeFileSync(path.join(repoDir, "stray_debug.tmp"), "junk\n", "utf8");
      },
      runHostChecks: () => false,
      runMergePow: async () => null,
      runCrossSliceAudit: async () => "",
      rollback: (sha) => rollbackToCommitClean(sha, repoDir),
      escalate: () => {},
    });

    assert.equal(res.ok, false);
    const headAfter = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repoDir,
      encoding: "utf8",
    }).trim();
    assert.equal(headAfter, preMergeSha);
    assert.equal(existsSync(path.join(repoDir, "stray_debug.tmp")), false);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(logsDir, { recursive: true, force: true });
  }
});

test("P0 contract: buildTrackerGraphSnapshot treats canonical ready-for-agent tickets as ready and withPeriodicHeartbeat runs cleanly", async () => {
  const graph = buildTrackerGraphSnapshot([
    { id: "feat/01", title: "Ready canonical slice", status: "ready-for-agent", blocked_by: [], split_depth: 0 },
    { id: "feat/02", title: "Blocked child slice", status: "ready-for-agent", blocked_by: ["feat/01"], split_depth: 1 },
    { id: "feat/03", title: "Escalated slice", status: "ready-for-human", blocked_by: [], split_depth: 0 },
    { id: "feat/00", title: "Done parent", status: "split", blocked_by: [], split_depth: 0 },
  ]);

  assert.deepEqual(graph.readyIds, ["feat/01"]);
  assert.deepEqual(graph.blockedIds, ["feat/02"]);
  assert.deepEqual(graph.needsHumanIds, ["feat/03"]);
  assert.equal(graph.hasCycles, false);

  const result = await withPeriodicHeartbeat("test:hb", async () => "ok", 5);
  assert.equal(result, "ok");
});

test("cleanupReviewWorktreeAndBranch removes dirty review worktree and review branch on exit/throw", async () => {
  const repoDir = mkdtempSync(path.join(os.tmpdir(), "sandcastle-review-cleanup-"));
  const reviewBranch = "sandcastle-review/demo-1-r1-test";
  let reviewWorktreePath: string | null = null;
  try {
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "pipe" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir, stdio: "pipe" });
    execFileSync("git", ["config", "user.name", "Test Bot"], { cwd: repoDir, stdio: "pipe" });
    writeFileSync(path.join(repoDir, "app.py"), "VALUE = 1\n", "utf8");
    execFileSync("git", ["add", "app.py"], { cwd: repoDir, stdio: "pipe" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "pipe" });
    execFileSync("git", ["branch", "sandcastle/ticket-1"], { cwd: repoDir, stdio: "pipe" });

    const stubSandbox = sandcastle.createBindMountSandboxProvider({
      name: "stub",
      create: async ({ worktreePath }) => ({
        worktreePath,
        exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
        copyFileIn: async () => {},
        copyFileOut: async () => {},
        close: async () => {},
      }),
    });

    try {
      await using reviewSandbox = await sandcastle.createSandbox({
        sandbox: stubSandbox,
        branch: reviewBranch,
        baseBranch: "sandcastle/ticket-1",
        cwd: repoDir,
      });
      reviewWorktreePath = reviewSandbox.worktreePath;
      writeFileSync(path.join(reviewSandbox.worktreePath, "untracked_probe.tmp"), "remnant\n", "utf8");
      throw new Error("simulated review failure");
    } catch {
      /* expected */
    } finally {
      cleanupReviewWorktreeAndBranch(reviewWorktreePath, reviewBranch, repoDir);
    }

    assert.ok(reviewWorktreePath !== null);
    assert.equal(existsSync(reviewWorktreePath), false);
    const worktreeList = execFileSync("git", ["worktree", "list", "--porcelain"], {
      cwd: repoDir,
      encoding: "utf8",
    });
    assert.equal(worktreeList.includes(reviewBranch), false);
    const branchList = execFileSync("git", ["branch", "--list", reviewBranch], {
      cwd: repoDir,
      encoding: "utf8",
    }).trim();
    assert.equal(branchList, "");
    const baseBranchList = execFileSync("git", ["branch", "--list", "sandcastle/ticket-1"], {
      cwd: repoDir,
      encoding: "utf8",
    }).trim();
    assert.notEqual(baseBranchList, "");
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test("F5: tryHostMergeBatch merges clean branches, resolves local_tracker tickets, and rolls back atomically on conflict", () => {
  const initMergeRepo = (): { dir: string; t1: PlannedTicket; t2: PlannedTicket; cleanup: () => void } => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "sandcastle-host-merge-"));
    mkdirSync(path.join(dir, "scripts"), { recursive: true });
    mkdirSync(path.join(dir, ".scratch", "demo", "issues"), { recursive: true });
    copyFileSync(path.join(REPO_ROOT, "scripts", "local_tracker.py"), path.join(dir, "scripts", "local_tracker.py"));
    copyFileSync(
      path.join(REPO_ROOT, "scripts", "tracker_renumber.py"),
      path.join(dir, "scripts", "tracker_renumber.py"),
    );
    for (const [num, slug] of [
      ["01", "alpha"],
      ["02", "beta"],
    ]) {
      writeFileSync(
        path.join(dir, ".scratch", "demo", "issues", `${num}-${slug}.md`),
        `# Ticket ${num}\n\n**Status:** ready-for-agent\n**Blocked by:** None\n**Split depth:** 0\n`,
        "utf8",
      );
    }
    writeFileSync(path.join(dir, "shared.py"), "VALUE = 0\n", "utf8");
    execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "pipe" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "pipe" });
    execFileSync("git", ["config", "user.name", "Test Bot"], { cwd: dir, stdio: "pipe" });
    execFileSync("git", ["add", "."], { cwd: dir, stdio: "pipe" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "pipe" });
    return {
      dir,
      t1: { id: "demo/01", title: "Ticket 01", branch: "sandcastle/demo-01", splitDepth: 0 },
      t2: { id: "demo/02", title: "Ticket 02", branch: "sandcastle/demo-02", splitDepth: 0 },
      cleanup: () => rmSync(dir, { recursive: true, force: true }),
    };
  };

  // 1. Clean 2-branch fast-path merge + tracker resolve + .scratch commit
  const clean = initMergeRepo();
  try {
    execFileSync("git", ["checkout", "-b", clean.t1.branch], { cwd: clean.dir, stdio: "pipe" });
    writeFileSync(path.join(clean.dir, "alpha.py"), "ALPHA = 1\n", "utf8");
    execFileSync("git", ["add", "alpha.py"], { cwd: clean.dir, stdio: "pipe" });
    execFileSync("git", ["commit", "-m", "feat: alpha"], { cwd: clean.dir, stdio: "pipe" });

    execFileSync("git", ["checkout", "main"], { cwd: clean.dir, stdio: "pipe" });
    execFileSync("git", ["checkout", "-b", clean.t2.branch], { cwd: clean.dir, stdio: "pipe" });
    writeFileSync(path.join(clean.dir, "beta.py"), "BETA = 2\n", "utf8");
    execFileSync("git", ["add", "beta.py"], { cwd: clean.dir, stdio: "pipe" });
    execFileSync("git", ["commit", "-m", "feat: beta"], { cwd: clean.dir, stdio: "pipe" });

    execFileSync("git", ["checkout", "main"], { cwd: clean.dir, stdio: "pipe" });
    const res = tryHostMergeBatch([clean.t1, clean.t2], PYTHON_BIN, clean.dir);
    assert.equal(res.ok, true);
    assert.equal(existsSync(path.join(clean.dir, "alpha.py")), true);
    assert.equal(existsSync(path.join(clean.dir, "beta.py")), true);
    const status = execFileSync("git", ["status", "--porcelain"], { cwd: clean.dir, encoding: "utf8" }).trim();
    assert.equal(status, "");
    const resolvedOut = execFileSync(
      PYTHON_BIN,
      ["scripts/local_tracker.py", "list", "--status", "resolved", "--json"],
      { cwd: clean.dir, encoding: "utf8" },
    );
    const resolvedIds = (JSON.parse(resolvedOut) as { id: string }[]).map((t) => t.id);
    assert.deepEqual(resolvedIds, ["demo/01", "demo/02"]);
  } finally {
    clean.cleanup();
  }

  // 2. Conflicting 2nd branch aborts merge and rolls back 1st merge atomically to preMergeSha
  const clash = initMergeRepo();
  try {
    const preMergeSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: clash.dir, encoding: "utf8" }).trim();
    execFileSync("git", ["checkout", "-b", clash.t1.branch], { cwd: clash.dir, stdio: "pipe" });
    writeFileSync(path.join(clash.dir, "shared.py"), "VALUE = 1\n", "utf8");
    execFileSync("git", ["add", "shared.py"], { cwd: clash.dir, stdio: "pipe" });
    execFileSync("git", ["commit", "-m", "feat: shared 1"], { cwd: clash.dir, stdio: "pipe" });

    execFileSync("git", ["checkout", "main"], { cwd: clash.dir, stdio: "pipe" });
    execFileSync("git", ["checkout", "-b", clash.t2.branch], { cwd: clash.dir, stdio: "pipe" });
    writeFileSync(path.join(clash.dir, "shared.py"), "VALUE = 2\n", "utf8");
    execFileSync("git", ["add", "shared.py"], { cwd: clash.dir, stdio: "pipe" });
    execFileSync("git", ["commit", "-m", "feat: shared 2"], { cwd: clash.dir, stdio: "pipe" });

    execFileSync("git", ["checkout", "main"], { cwd: clash.dir, stdio: "pipe" });
    const res = tryHostMergeBatch([clash.t1, clash.t2], PYTHON_BIN, clash.dir);
    assert.equal(res.ok, false);
    assert.ok(res.error);
    const headAfter = execFileSync("git", ["rev-parse", "HEAD"], { cwd: clash.dir, encoding: "utf8" }).trim();
    assert.equal(headAfter, preMergeSha);
    assert.equal(existsSync(path.join(clash.dir, ".git", "MERGE_HEAD")), false);
    assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: clash.dir, encoding: "utf8" }).trim(), "");
  } finally {
    clash.cleanup();
  }
});
