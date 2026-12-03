import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { RunTracer } from "./diagnostics.js";
import {
  classifyFailureCategory,
  computeCrossRunTrends,
  exportSpanOtlpAsync,
  formatTrendsReport,
  generateImprovementProposals,
  loadAllRunTraces,
  writeImprovementBacklog,
} from "./telemetry-trends.js";

test("telemetry-trends aggregates multi-run first-pass rate, failure buckets, proposals, and improvement-backlog.md", () => {
  const logsDir = mkdtempSync(path.join(os.tmpdir(), "sandcastle-trends-"));
  const prevTraceEnv = process.env["SANDCASTLE_TRACE_FILE"];
  const prevOtelEnv = process.env["OTEL_EXPORTER_OTLP_ENDPOINT"];
  try {
    delete process.env["SANDCASTLE_TRACE_FILE"];
    delete process.env["OTEL_EXPORTER_OTLP_ENDPOINT"];

    // Run 1: 1 slice needed a fix due to mutation gate failure + high context
    const run1 = new RunTracer(logsDir, false);
    run1.recordSpan({
      cycle: 1, sliceId: "feat/01", phase: "implement", outcome: "pass", durationMs: 60_000,
      toolCalls: 28, contextTokens: 140_000, contextLimit: 200_000, diffLines: 180,
    });
    run1.recordSpan({
      cycle: 1, sliceId: "feat/01", phase: "verify", outcome: "fail", durationMs: 30_000,
      detail: "Mutation score 70% < 85%",
    });
    run1.recordSpan({
      cycle: 1, sliceId: "feat/01", phase: "fix", outcome: "pass", durationMs: 45_000,
      toolCalls: 14, contextTokens: 135_000, contextLimit: 200_000,
    });

    // Run 2: 2 slices — 1 first-pass, 1 verify mutation failure
    const run2 = new RunTracer(logsDir, false);
    run2.recordSpan({
      cycle: 1, sliceId: "feat/02", phase: "implement", outcome: "pass", durationMs: 50_000,
      toolCalls: 18, contextTokens: 130_000, contextLimit: 200_000,
    });
    run2.recordSpan({
      cycle: 1, sliceId: "feat/03", phase: "implement", outcome: "pass", durationMs: 55_000,
      toolCalls: 22, contextTokens: 132_000, contextLimit: 200_000,
    });
    run2.recordSpan({
      cycle: 1, sliceId: "feat/03", phase: "verify", outcome: "fail", durationMs: 25_000,
      detail: "check.py failed on pytest",
    });
    run2.recordSpan({
      cycle: 1, sliceId: "feat/03", phase: "fix", outcome: "pass", durationMs: 40_000,
      toolCalls: 12, contextTokens: 130_000, contextLimit: 200_000,
    });

    const runs = loadAllRunTraces(logsDir);
    assert.equal(runs.length, 2);

    const trends = computeCrossRunTrends(runs);
    assert.equal(trends.runCount, 2);
    assert.equal(trends.totalSlices, 3);
    assert.equal(trends.firstPassSlices, 1);
    assert.equal(trends.firstPassRate, 33);
    assert.equal(trends.recentFirstPassDelta, 50); // Run 1: 0% -> Run 2: 50% (+50 pts)
    assert.equal(trends.topFailures[0]?.category, "mutation_or_check");
    assert.equal(trends.topFailures[0]?.count, 2);

    const proposals = generateImprovementProposals(trends);
    assert.ok(proposals.some((p) => p.id === "fail-mutation_or_check"));
    assert.ok(proposals.some((p) => p.id === "ctx-implement"));

    const report = formatTrendsReport(trends, proposals);
    assert.match(report, /First-pass rate:\s+33%/u);
    assert.match(report, /mutation_or_check: 2x/u);

    const backlogPath = writeImprovementBacklog(logsDir, trends, proposals);
    const backlogText = readFileSync(backlogPath, "utf8");
    assert.match(backlogText, /Sandcastle Improvement Backlog/u);
    assert.match(backlogText, /Reduce check\.py \/ mutation gate failures/u);

    // Classifier & OTLP no-op sanity checks
    assert.equal(classifyFailureCategory("verify", "fail", "test_guard tamper"), "tamper_guard");
    assert.equal(classifyFailureCategory("review", "pass", "ok"), undefined);
    exportSpanOtlpAsync(runs[0]![0]!); // no-op when OTEL_EXPORTER_OTLP_ENDPOINT is unset
  } finally {
    if (prevTraceEnv === undefined) delete process.env["SANDCASTLE_TRACE_FILE"];
    else process.env["SANDCASTLE_TRACE_FILE"] = prevTraceEnv;
    if (prevOtelEnv === undefined) delete process.env["OTEL_EXPORTER_OTLP_ENDPOINT"];
    else process.env["OTEL_EXPORTER_OTLP_ENDPOINT"] = prevOtelEnv;
    rmSync(logsDir, { recursive: true, force: true });
  }
});
