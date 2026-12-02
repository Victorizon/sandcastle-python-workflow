import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildCoachNudges } from "./coach.js";
import {
  assessDiffScopeDrift,
  countOpenScopeDiscoveries,
  detectScopeCreepFindings,
  findScopeExpandingSubtickets,
  formatSpecContractForPrompt,
  parseSpecContract,
  recordScopeDiscovery,
} from "./scope-guard.js";
import { classifyStopDeterministically } from "./temporal-strategist.js";

test("Layer 1: parses REQ/INV/OUT spec contract and locks unspec_edge_case findings as Strategic Scope Decisions", () => {
  const spec = parseSpecContract(
    [
      "# Parser Spec",
      "- **REQ-01:** Parse flat key/value fields with 100% parity",
      "- **INV-01:** Fail closed on malformed records",
      "- **OUT-01:** Arbitrary 4+ level recursive nesting is out of scope",
    ].join("\n"),
    "docs/specs/parser.md",
  );
  assert.equal(spec.requirements.length, 1);
  assert.equal(spec.invariants.length, 1);
  assert.equal(spec.outOfScope.length, 1);
  assert.match(formatSpecContractForPrompt(spec), /OUT-01: Arbitrary 4\+ level recursive nesting/u);

  const findings = [
    {
      id: "deep-nesting",
      summary: "Parser does not handle 5-level arbitrary recursive nesting",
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
    { title: "Slice A: flat field extraction", scope_expansion: false },
    { title: "Slice B: recursive deep nesting engine", scope_expansion: true },
  ]);
  assert.deepEqual(expanded, ["Slice B: recursive deep nesting engine"]);

  const tmp = mkdtempSync(path.join(os.tmpdir(), "sandcastle-scope-"));
  try {
    recordScopeDiscovery({ ticketId: "parser/01", source: "reviewer", summary: "Deep nesting depth > 3", repoRoot: tmp });
    recordScopeDiscovery({ ticketId: "parser/02", source: "splitter", summary: "Dynamic schema inference", repoRoot: tmp });
    // Duplicate summary should not double-count
    recordScopeDiscovery({ ticketId: "parser/02", source: "splitter", summary: "Dynamic schema inference", repoRoot: tmp });

    const counts = countOpenScopeDiscoveries(tmp);
    assert.equal(counts.count, 2);
    assert.deepEqual(counts.files, [".scratch/parser/scope-discoveries.md"]);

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
