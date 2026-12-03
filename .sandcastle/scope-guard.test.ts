import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildCoachNudges } from "./coach.js";
import {
  assessDiffScopeDrift,
  buildReviewScopeContext,
  countOpenScopeDiscoveries,
  detectScopeCreepFindings,
  findScopeExpandingSubtickets,
  formatSpecContractForPrompt,
  loadSpecForTicket,
  parseSpecContract,
  recordScopeDiscovery,
} from "./scope-guard.js";
import { classifyStopDeterministically } from "./temporal-strategist.js";
import { mergeFindings } from "./temporal-types.js";

test("Layer 1: parses REQ/INV/OUT spec contract and locks unspec_edge_case findings as Strategic Scope Decisions", () => {
  const spec = parseSpecContract(
    [
      "# Feature Spec",
      "- **REQ-01:** Evaluate allowlisted orders with fail-closed defaults",
      "- **INV-01:** Fail closed on malformed records",
      "- **OUT-01:** Multi-region cascading fallback chains are out of scope",
    ].join("\n"),
    "docs/specs/order-triage.md",
  );
  assert.equal(spec.requirements.length, 1);
  assert.equal(spec.invariants.length, 1);
  assert.equal(spec.outOfScope.length, 1);
  assert.match(formatSpecContractForPrompt(spec), /OUT-01: Multi-region cascading fallback chains/u);

  const findings = [
    {
      id: "unspec-fallback",
      summary: "Handler does not implement multi-region cascading fallback chains",
      seenCount: 1,
      scopeBasis: "unspec_edge_case" as const,
    },
  ];
  const creep = detectScopeCreepFindings(findings);
  assert.equal(creep.detected, true);
  assert.equal(creep.uncoveredSummaries.length, 1);

  // Deterministic Strategist lock MUST force strategic pause (never auto-burn Fixer rounds)
  const lock = classifyStopDeterministically({
    reason: "Review limit reached",
    openFindings: findings,
    budgetRemaining: 3,
  });
  assert.equal(lock.forcedStrategic, true);
  assert.ok(lock.lockReasons.some((r) => /Scope creep \/ uncovered depth detected/u.test(r)));
});

test("Layer 2: deterministic diff-vs-ticket scope audit flags unrequested production files and budget overages", () => {
  const ticketMd = "Update `src/app/processors/order_triage.py` to handle blank channel.\n";
  const clean = assessDiffScopeDrift({
    ticketMarkdown: ticketMd,
    changedFiles: ["src/app/processors/order_triage.py", "tests/test_order_triage.py"],
    measuredRawLines: 45,
    lineBudget: 200,
  });
  assert.equal(clean.hasScopeWarnings, false);

  const drifted = assessDiffScopeDrift({
    ticketMarkdown: ticketMd,
    changedFiles: [
      "src/app/processors/order_triage.py",
      "src/app/adapters/unrelated_client.py",
      "tests/test_order_triage.py",
    ],
    measuredRawLines: 260,
    lineBudget: 200,
  });
  assert.equal(drifted.hasScopeWarnings, true);
  assert.deepEqual(drifted.unrequestedFiles, ["src/app/adapters/unrelated_client.py"]);
  assert.equal(drifted.overBudget, true);
  assert.match(drifted.summary, /unrelated_client\.py/u);
});

test("Layer 3 & Mid-Project Re-Grill: tracks Splitter scope expansions and triggers Workflow Coach nudge at >= 2 discoveries", () => {
  const expanded = findScopeExpandingSubtickets([
    { title: "Slice A: core rule validation", scope_expansion: false },
    { title: "Slice B: generalized multi-region fallback engine", scope_expansion: true },
  ]);
  assert.deepEqual(expanded, ["Slice B: generalized multi-region fallback engine"]);

  const tmp = mkdtempSync(path.join(os.tmpdir(), "sandcastle-scope-"));
  try {
    recordScopeDiscovery({ ticketId: "triage/01", source: "reviewer", summary: "Multi-region cascading fallback", repoRoot: tmp });
    recordScopeDiscovery({ ticketId: "triage/02", source: "splitter", summary: "Dynamic rule hot-reloading", repoRoot: tmp });
    // Duplicate summary should not double-count
    recordScopeDiscovery({ ticketId: "triage/02", source: "splitter", summary: "Dynamic rule hot-reloading", repoRoot: tmp });

    const counts = countOpenScopeDiscoveries(tmp);
    assert.equal(counts.count, 2);
    assert.deepEqual(counts.files, [".scratch/triage/scope-discoveries.md"]);

    const nudges = buildCoachNudges({
      currentBranch: "feat/parser",
      modifiedFiles: [],
      staleWorkBranches: 0,
      openHumanTickets: 0,
      openTriageTickets: 0,
      openReadyTickets: 1,
      latestReportPath: null,
      latestReportAgeHours: null,
      openScopeDiscoveries: counts.count,
      scopeDiscoveryFiles: counts.files,
    });
    assert.ok(nudges.some((n) => /mid-project \$grill-me/u.test(n.title)));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("P0 regression: loadSpecForTicket reads .scratch/<feature>/spec.md, ignores scripts/check.py, handles git renames, and mergeFindings preserves scopeBasis", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "sandcastle-scope-p0-"));
  try {
    mkdirSync(path.join(tmp, ".scratch", "billing"), { recursive: true });
    writeFileSync(
      path.join(tmp, ".scratch", "billing", "spec.md"),
      "- **REQ-01:** Export invoices\n- **OUT-01:** Multi-currency FX\n",
      "utf8",
    );
    const loaded = loadSpecForTicket("billing/01", tmp);
    assert.ok(loaded);
    assert.equal(loaded.specPath, ".scratch/billing/spec.md");
    assert.equal(loaded.requirements[0]?.id, "REQ-01");
    assert.equal(loaded.outOfScope[0]?.id, "OUT-01");

    // Acceptance criteria mentioning `scripts/check.py` must NOT trigger false scope drift on src/ edits
    const noFalsePositive = assessDiffScopeDrift({
      ticketMarkdown: "Acceptance criteria:\n- `python scripts/check.py` passes\n",
      changedFiles: ["src/app/billing.py"],
      measuredRawLines: 25,
      lineBudget: 200,
    });
    assert.equal(noFalsePositive.hasScopeWarnings, false);

    // Git rename syntax `src/app/{old.py => billing.py}` must resolve cleanly to `src/app/billing.py`
    const reviewCtx = buildReviewScopeContext({
      ticketId: "billing/01",
      ticketMarkdown: "Targets: `src/app/billing.py`",
      numstatStdout: "12\t4\tsrc/app/{old.py => billing.py}\n",
      measuredRawLines: 16,
      lineBudget: 200,
      repoRoot: tmp,
    });
    assert.match(reviewCtx.specContractPrompt, /REQ-01/u);
    assert.match(reviewCtx.scopeAuditPrompt, /Scope audit clean/u);

    // mergeFindings must preserve scopeBasis and reqId so deterministic Scope Creep Lock #8 fires
    const merged = mergeFindings(
      [],
      [{ id: "fx-edge", summary: "Add multi-currency FX", seenCount: 1, scopeBasis: "unspec_edge_case", reqId: "OUT-01" }],
    );
    assert.equal(merged[0]?.scopeBasis, "unspec_edge_case");
    assert.equal(merged[0]?.reqId, "OUT-01");
    assert.equal(detectScopeCreepFindings(merged).detected, true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
