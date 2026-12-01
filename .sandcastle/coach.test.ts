import assert from "node:assert/strict";
import test from "node:test";
import {
  type WorkspaceCoachSignals,
  buildCoachNudges,
  formatCoachOutput,
  formatEndOfRunFooter,
  pickContextualTip,
} from "./coach.js";

function baseSignals(overrides: Partial<WorkspaceCoachSignals> = {}): WorkspaceCoachSignals {
  return {
    currentBranch: "feat/demo",
    modifiedFiles: [],
    staleWorkBranches: 0,
    openHumanTickets: 0,
    openTriageTickets: 0,
    openReadyTickets: 0,
    latestReportPath: null,
    latestReportAgeHours: null,
    ...overrides,
  };
}

test("Workflow Coach prioritizes human blockers, branch safety, latest PM report, and Hypothesis deep fuzzing", () => {
  const signals = baseSignals({
    currentBranch: "main",
    modifiedFiles: ["src/app/processors/order_triage.py"],
    openHumanTickets: 2,
    latestReportPath: ".sandcastle/logs/reports/factory-parser-2026-11-28.html",
    latestReportAgeHours: 1.2,
  });

  const nudges = buildCoachNudges(signals);
  const titles = nudges.map((n) => n.title);

  assert.equal(nudges[0]?.priority, "urgent");
  assert.ok(titles.some((t) => t.includes("human-escalated")));
  assert.ok(titles.some((t) => t.includes("Move uncommitted src/ edits off main")));
  assert.ok(titles.some((t) => t.includes("latest PM HTML report")));
  assert.ok(titles.some((t) => t.includes("Hypothesis fuzzing")));

  const rendered = formatCoachOutput(signals, nudges);
  assert.ok(rendered.includes("Workflow Coach"));
  assert.ok(rendered.includes(".sandcastle/logs/reports/factory-parser-2026-11-28.html"));
});

test("Workflow Coach recommends single supervised Temporal runner for ready slices", () => {
  const signals = baseSignals({ openReadyTickets: 3 });
  const nudges = buildCoachNudges(signals);
  assert.ok(nudges.some((n) => n.title.includes("launch supervised Temporal runner")));

  const footer = formatEndOfRunFooter({
    kind: "prototype",
    reportPath: ".sandcastle/logs/reports/prototype-01-2-2026-11-28.html",
  });
  assert.ok(footer.includes("Workflow Coach"));
  assert.ok(footer.includes("prototype-01-2-2026-11-28.html"));
});

test("pickContextualTip matches concise loading-screen tips to prompt context and rotates by default", () => {
  assert.match(pickContextualTip("hit a weird merge timing bug"), /diagnose|upstream_report/u);
  assert.match(pickContextualTip("onboarding a new work laptop setup"), /setup\.py/u);
  assert.match(pickContextualTip("mine legacy quirks into adrs"), /adr_miner\.py/u);
  const tipA = pickContextualTip(undefined, 0);
  const tipB = pickContextualTip(undefined, 1);
  assert.notEqual(tipA, tipB);
});
