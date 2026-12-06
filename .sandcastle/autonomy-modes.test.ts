import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createAgent, createDockerSandbox, resolveAgentKind } from "./agent-factory.js";
import {
  DeliveryReportSchema,
  commitCommentChanges,
  renderDeliveryReportMarkdown,
  verifyCommentOnlyDiff,
} from "./goal-closeout.js";
import {
  buildJiraMarkup,
  renderPmHtmlReport,
  writePmHtmlReport,
} from "./pm-report.js";
import {
  acquireRunLock,
  validatePlannedTicketsAgainstTracker,
  verifyAgentCliInDockerImage,
} from "./preflight.js";
import {
  computeDeterministicScore,
  renderPrototypeReport,
} from "./prototype.js";
import { resolvePythonBin } from "./resilience.js";
import { SplitPlanSchema } from "./slice-container.js";

test("prototype deterministic scorer rewards passing gates, high mutation score, and brevity", () => {
  const conciseWinner = computeDeterministicScore({
    checkPassed: true,
    coveragePercent: 100,
    mutationScore: 95,
    diffLines: 140,
  });
  const bloatedPass = computeDeterministicScore({
    checkPassed: true,
    coveragePercent: 90,
    mutationScore: 86,
    diffLines: 480,
  });
  const failedVariant = computeDeterministicScore({
    checkPassed: false,
    coveragePercent: 100,
    mutationScore: 100,
    diffLines: 100,
  });

  assert.ok(conciseWinner > bloatedPass);
  assert.ok(bloatedPass > failedVariant);

  const md = renderPrototypeReport(
    "signal-parser",
    "Compare 3 signal parser architectures",
    [
      {
        variant: "A",
        name: "Minimal Deep Module",
        branch: "prototype/signal-parser-a",
        checkPassed: true,
        diffFiles: 2,
        diffLines: 140,
        coveragePercent: 100,
        mutationScore: 95,
        deterministicRankScore: conciseWinner,
      },
    ],
    {
      winner: "A",
      ranking: [
        {
          variant: "A",
          branch: "prototype/signal-parser-a",
          verdict: "Cleanest interface and strongest mutation kill score.",
          strengths: ["Tiny seam"],
          weaknesses: ["Less extensible"],
        },
      ],
      hybridRecommendation: "Use Variant A directly.",
      mergeAction: "Inspect diff and reimplement cleanly on feature branch.",
    },
  );
  assert.ok(md.includes("Adversarial Judge Winner:** **Variant A**"));
});

test("pm-report generates styled offline HTML with 1-click Jira markup", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "sandcastle-pm-report-"));
  try {
    const input = {
      kind: "goal" as const,
      slug: "parser-upgrade",
      title: "Goal Achieved: Signal Parser Upgrade",
      status: "success" as const,
      statusLabel: "GOAL MET",
      executiveSummary: "All 4 slices passed 6 gates and Hypothesis property fuzzing.",
      metrics: [
        { label: "Slices", value: "4 / 4" },
        { label: "Mutation Kill", value: "93.3%" },
      ],
      sections: [
        {
          heading: "Deliverables",
          bullets: ["Extracted clean signal parser", "Added 50-case Hypothesis fuzzing"],
        },
      ],
    };
    const jira = buildJiraMarkup(input);
    assert.ok(jira.includes("h2. Goal Achieved: Signal Parser Upgrade"));
    assert.ok(jira.includes("{panel:title=Executive Summary (GOAL MET)"));

    const html = renderPmHtmlReport(input);
    assert.ok(html.includes("Copy Jira Markup"));
    assert.ok(html.includes("Print / PDF"));

    const saved = writePmHtmlReport(input, tmp);
    assert.ok(readFileSync(saved, "utf8").includes("Signal Parser Upgrade"));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("preflight lock blocks concurrent active runs and auto-recovers stale dead-PID locks", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "sandcastle-lock-"));
  try {
    const release = acquireRunLock(".run.lock", "factory", tmp);
    assert.throws(() => acquireRunLock(".run.lock", "factory", tmp), /Another Sandcastle factory/u);
    release();

    // Simulate a crashed process leaving a dead PID lockfile -> must auto-recover
    writeFileSync(
      path.join(tmp, ".run.lock"),
      JSON.stringify({ pid: 99999999, label: "crashed-run", startedAt: "2026-01-01T00:00:00Z" }),
      "utf8",
    );
    const releaseRecovered = acquireRunLock(".run.lock", "factory", tmp);
    releaseRecovered();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("validatePlannedTicketsAgainstTracker drops blocked/unknown tickets and enforces ground-truth splitDepth", () => {
  const tracker = [
    { id: "feat/01", status: "ready-for-agent", split_depth: 1, open_blockers: [] },
    { id: "feat/02", status: "ready-for-agent", split_depth: 0, open_blockers: ["feat/01"] },
  ];
  const planned = [
    // Planner lied splitDepth: 0 on a depth-1 child!
    { id: "feat/01", title: "Child slice", branch: "sandcastle/feat/01", splitDepth: 0 },
    // Planner picked a still-blocked ticket!
    { id: "feat/02", title: "Blocked slice", branch: "sandcastle/feat/02", splitDepth: 0 },
    // Planner hallucinated a nonexistent ticket!
    { id: "feat/99", title: "Ghost slice", branch: "sandcastle/feat/99", splitDepth: 0 },
  ];

  const { valid, droppedReasons } = validatePlannedTicketsAgainstTracker(planned, tracker);
  assert.equal(valid.length, 1);
  assert.equal(valid[0]?.id, "feat/01");
  assert.equal(valid[0]?.splitDepth, 1);
  assert.equal(droppedReasons.length, 2);
});

test("agent-factory defaults to codex, honors SANDCASTLE_AGENT env var, and switches cleanly to claude", () => {
  const prev = process.env["SANDCASTLE_AGENT"];
  try {
    delete process.env["SANDCASTLE_AGENT"];
    assert.equal(resolveAgentKind(undefined), "codex");
    assert.equal(resolveAgentKind("claude"), "claude");
    assert.equal(resolveAgentKind(" CLAUDE-CODE "), "claude");
    assert.equal(resolveAgentKind("codex"), "codex");

    process.env["SANDCASTLE_AGENT"] = "claude";
    assert.equal(resolveAgentKind(undefined), "claude");
    const defaultClaude = createAgent("medium", "claude");
    assert.equal(defaultClaude.captureSessions, false);
    assert.equal(createAgent("high", "codex", { captureSessions: true }).captureSessions, true);
    assert.equal(createAgent("high", "codex").captureSessions, false);
    assert.ok(createDockerSandbox("sandcastle:python-codex", "claude"));
    assert.ok(createDockerSandbox("sandcastle:python-codex", "codex"));
  } finally {
    if (prev === undefined) delete process.env["SANDCASTLE_AGENT"];
    else process.env["SANDCASTLE_AGENT"] = prev;
  }
});

test("goal-closeout renders plain-English PM delivery report with key decisions and accounting", () => {
  const parsed = DeliveryReportSchema.parse({
    title: "Parser Parity Refactor",
    executiveSummary: "Replaced legacy regex parsing with deterministic field extraction at 100% parity.",
    whatWasBuilt: ["Extracted normalized record parser", "Added 200+ replay fixtures"],
    keyDecisions: [
      {
        decision: "Fail closed on ambiguous date formats",
        rationale: "Prevents silent mis-parsing of malformed vendor records.",
        tradeOff: "Routes ambiguous rows to manual review instead of guessing.",
      },
    ],
    verificationProof: ["All 6 Python gates passed", "Independent Reviewer approved all slices"],
    knownLimitationsAndNextSteps: ["Resolve 2 minor accuracy edge cases on legacy multi-line notes"],
  });
  const md = renderDeliveryReportMarkdown({
    goalId: "parser-refactor",
    baseRef: "abc1234",
    report: parsed,
    commentsAdded: true,
    accountingText: "Active wall time: 19.4 h",
  });
  assert.match(md, /# Delivery Report: Parser Parity Refactor/u);
  assert.match(md, /Fail closed on ambiguous date formats/u);
  assert.match(md, /Decision Comments Pass:\*\* Applied & verified/u);
  assert.match(md, /Active wall time: 19\.4 h/u);
});

test("mechanical guards: verifyCommentOnlyDiff accepts comment-only edits, rejects AST edits, and SplitPlanSchema rejects forward/self deps", () => {
  const repoDir = mkdtempSync(path.join(os.tmpdir(), "sandcastle-ast-guard-"));
  const pythonBin = resolvePythonBin();
  try {
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "pipe" });
    execFileSync("git", ["config", "user.email", "test@example.test"], { cwd: repoDir, stdio: "pipe" });
    execFileSync("git", ["config", "user.name", "Test Bot"], { cwd: repoDir, stdio: "pipe" });
    writeFileSync(path.join(repoDir, "calc.py"), "def add(a: int, b: int) -> int:\n    return a + b\n", "utf8");
    execFileSync("git", ["add", "calc.py"], { cwd: repoDir, stdio: "pipe" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "pipe" });
    const baseSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();

    // Comment-only edit -> PASS
    writeFileSync(
      path.join(repoDir, "calc.py"),
      "# Decision: keep pure addition for deterministic replay\ndef add(a: int, b: int) -> int:\n    return a + b\n",
      "utf8",
    );
    execFileSync("git", ["add", "calc.py"], { cwd: repoDir, stdio: "pipe" });
    execFileSync("git", ["commit", "-m", "docs: add comment"], { cwd: repoDir, stdio: "pipe" });
    assert.equal(verifyCommentOnlyDiff(baseSha, pythonBin, repoDir).ok, true);

    // Executable AST change -> FAIL
    writeFileSync(path.join(repoDir, "calc.py"), "def add(a: int, b: int) -> int:\n    return a + b + 1\n", "utf8");
    execFileSync("git", ["add", "calc.py"], { cwd: repoDir, stdio: "pipe" });
    execFileSync("git", ["commit", "-m", "oops: logic change"], { cwd: repoDir, stdio: "pipe" });
    assert.equal(verifyCommentOnlyDiff(baseSha, pythonBin, repoDir).ok, false);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }

  // SplitPlanSchema must reject forward/self blocked_by_indexes
  const invalidSplit = SplitPlanSchema.safeParse({
    reason: "too large",
    subtickets: [
      { title: "Slice 1", what_to_build: "A", acceptance_criteria: ["ok"], blocked_by_indexes: [1] },
      { title: "Slice 2", what_to_build: "B", acceptance_criteria: ["ok"], blocked_by_indexes: [] },
    ],
  });
  assert.equal(invalidSplit.success, false);
});

test("Docker pre-bake & host cache: Dockerfile uses global npm pyright, compileall, MUTATION_WORKERS=4, and persistent Ruff/Hypothesis cache", () => {
  const dockerfilePath = path.resolve(import.meta.dirname, "Dockerfile");
  const dockerfile = readFileSync(dockerfilePath, "utf8");
  assert.match(dockerfile, /npm install -g .*pyright/u);
  assert.match(dockerfile, /rm -rf \/tmp\/repo-deps \/opt\/venv\/bin\/pyright\*/u);
  assert.match(dockerfile, /compileall -q \/opt\/venv/u);
  assert.match(dockerfile, /ENV MUTATION_WORKERS="4"/u);
  assert.match(dockerfile, /ENV RUFF_CACHE_DIR="\/tmp\/sandcastle-cache\/ruff"/u);
  assert.match(dockerfile, /ENV HYPOTHESIS_STORAGE_DIRECTORY="\/tmp\/sandcastle-cache\/hypothesis"/u);
});

test("F8: verifyCommentOnlyDiff checks working-tree/untracked edits and commitCommentChanges merges cleanly on main", () => {
  const repoDir = mkdtempSync(path.join(os.tmpdir(), "sandcastle-f8-comments-"));
  const pythonBin = resolvePythonBin();
  try {
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "pipe" });
    execFileSync("git", ["config", "user.email", "test@example.test"], { cwd: repoDir, stdio: "pipe" });
    execFileSync("git", ["config", "user.name", "Test Bot"], { cwd: repoDir, stdio: "pipe" });
    writeFileSync(path.join(repoDir, "calc.py"), "def add(a: int, b: int) -> int:\n    return a + b\n", "utf8");
    execFileSync("git", ["add", "calc.py"], { cwd: repoDir, stdio: "pipe" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "pipe" });
    const baseSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();

    // 1. Zero changes -> changedCount: 0
    const emptyRes = verifyCommentOnlyDiff(baseSha, pythonBin, repoDir);
    assert.equal(emptyRes.ok, true);
    assert.equal(emptyRes.changedCount, 0);

    // 2. Uncommitted working-tree comment-only edit (HEAD === baseSha) -> PASS with changedCount: 1
    writeFileSync(
      path.join(repoDir, "calc.py"),
      "# Decision: pure addition\ndef add(a: int, b: int) -> int:\n    return a + b\n",
      "utf8",
    );
    const workingPass = verifyCommentOnlyDiff(baseSha, pythonBin, repoDir);
    assert.equal(workingPass.ok, true);
    assert.equal(workingPass.changedCount, 1);

    // 3. Staged AST edit (HEAD === baseSha) -> FAIL
    writeFileSync(path.join(repoDir, "calc.py"), "def add(a: int, b: int) -> int:\n    return a - b\n", "utf8");
    execFileSync("git", ["add", "calc.py"], { cwd: repoDir, stdio: "pipe" });
    assert.equal(verifyCommentOnlyDiff(baseSha, pythonBin, repoDir).ok, false);

    // Restore comment-only edit and verify commitCommentChanges merges cleanly on `main`
    writeFileSync(
      path.join(repoDir, "calc.py"),
      "# Decision: pure addition\ndef add(a: int, b: int) -> int:\n    return a + b\n",
      "utf8",
    );
    commitCommentChanges("demo-goal", ["calc.py"], repoDir);
    assert.equal(execFileSync("git", ["symbolic-ref", "--short", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim(), "main");
    assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: repoDir, encoding: "utf8" }).trim(), "");
    assert.match(execFileSync("git", ["log", "-n", "3", "--oneline"], { cwd: repoDir, encoding: "utf8" }), /RALPH: Goal Closeout/u);
    const postCommitSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();

    // 4. Untracked non-.py file -> FAIL
    writeFileSync(path.join(repoDir, "notes.txt"), "stray\n", "utf8");
    assert.equal(verifyCommentOnlyDiff(postCommitSha, pythonBin, repoDir).ok, false);
    rmSync(path.join(repoDir, "notes.txt"));

    // 5. Untracked .py file -> FAIL (not present in baseSha)
    writeFileSync(path.join(repoDir, "extra.py"), "X = 1\n", "utf8");
    assert.equal(verifyCommentOnlyDiff(postCommitSha, pythonBin, repoDir).ok, false);
    rmSync(path.join(repoDir, "extra.py"));

    // 6. Non-ASCII UTF-8 characters (e.g. 'あ', '—') survive `git show` even with PYTHONUTF8=0
    writeFileSync(
      path.join(repoDir, "calc.py"),
      'def add(a: int, b: int) -> int:\n    """Return sum — あ."""\n    return a + b\n',
      "utf8",
    );
    execFileSync("git", ["add", "calc.py"], { cwd: repoDir, stdio: "pipe" });
    execFileSync("git", ["commit", "-m", "utf8 docstring"], { cwd: repoDir, stdio: "pipe" });
    const utf8BaseSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();
    writeFileSync(
      path.join(repoDir, "calc.py"),
      '# Decision: UTF-8 safe — あ\ndef add(a: int, b: int) -> int:\n    """Return sum — あ."""\n    return a + b\n',
      "utf8",
    );
    const prevUtf8 = process.env["PYTHONUTF8"];
    process.env["PYTHONUTF8"] = "0";
    try {
      const utf8Res = verifyCommentOnlyDiff(utf8BaseSha, pythonBin, repoDir);
      assert.equal(utf8Res.ok, true);
      assert.equal(utf8Res.changedCount, 1);
    } finally {
      if (prevUtf8 === undefined) delete process.env["PYTHONUTF8"];
      else process.env["PYTHONUTF8"] = prevUtf8;
    }
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test("F9: verifyAgentCliInDockerImage caches per imageId+cliBin, invalidates on rebuild/switch, and recovers from corrupt JSON", () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "sandcastle-f9-cache-"));
  const cachePath = path.join(tmpDir, "preflight-cli.json");
  try {
    let imageId = "sha256:image-v1";
    let versionCalls = 0;
    const ops = {
      inspectImageId: () => imageId,
      verifyCliVersion: (_img: string, cli: string) => {
        versionCalls += 1;
        return `${cli} 1.0.0`;
      },
    };

    // 1. Cold miss -> invokes verifyCliVersion and writes cache
    const first = verifyAgentCliInDockerImage("sandcastle:python-codex", "claude", { cachePath, ops });
    assert.equal(first.cached, false);
    assert.equal(versionCalls, 1);

    // 2. Warm hit -> skips verifyCliVersion
    const second = verifyAgentCliInDockerImage("sandcastle:python-codex", "claude", { cachePath, ops });
    assert.equal(second.cached, true);
    assert.equal(versionCalls, 1);

    // 3. Agent switch (claude -> codex) -> cache miss
    const codexRes = verifyAgentCliInDockerImage("sandcastle:python-codex", "codex", { cachePath, ops });
    assert.equal(codexRes.cached, false);
    assert.equal(versionCalls, 2);

    // 4. Image rebuild (digest changes) -> invalidates cache
    imageId = "sha256:image-v2";
    const rebuilt = verifyAgentCliInDockerImage("sandcastle:python-codex", "claude", { cachePath, ops });
    assert.equal(rebuilt.cached, false);
    assert.equal(rebuilt.imageId, "sha256:image-v2");
    assert.equal(versionCalls, 3);

    // 5. Corrupt JSON cache recovers cleanly
    writeFileSync(cachePath, "{not valid json", "utf8");
    const recovered = verifyAgentCliInDockerImage("sandcastle:python-codex", "claude", { cachePath, ops });
    assert.equal(recovered.cached, false);
    assert.equal(versionCalls, 4);

    // 6. SANDCASTLE_PREFLIGHT_CACHE=0 bypasses cache
    const bypassed = verifyAgentCliInDockerImage("sandcastle:python-codex", "claude", {
      cachePath,
      useCache: false,
      ops,
    });
    assert.equal(bypassed.cached, false);
    assert.equal(versionCalls, 5);

    // 7. Missing image or failing CLI throws without writing cache
    const failCachePath = path.join(tmpDir, "fail-cache.json");
    assert.throws(
      () =>
        verifyAgentCliInDockerImage("missing:img", "claude", {
          cachePath: failCachePath,
          ops: {
            inspectImageId: () => {
              throw new Error("No such image");
            },
            verifyCliVersion: () => {
              throw new Error("should not be called");
            },
          },
        }),
      /not found or unreadable/u,
    );
    assert.throws(
      () =>
        verifyAgentCliInDockerImage("sandcastle:python-codex", "claude", {
          cachePath: failCachePath,
          ops: {
            inspectImageId: () => "sha256:v1",
            verifyCliVersion: () => {
              throw new Error("claude missing");
            },
          },
        }),
      /Agent CLI preflight failed/u,
    );
    assert.equal(existsSync(failCachePath), false);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
