import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  RunTracer,
  computeProjectAccounting,
  formatAccountingReport,
  formatDiagnoseReport,
  loadTraceSpans,
  projectAllLogsToMemory,
  projectLogToMemory,
  resolveLatestTraceFile,
  sanitizeAndCompactLog,
  summarizeTrace,
} from "./diagnostics.js";

test("RunTracer writes JSONL phase spans, updates latest-trace pointer, and summarizes anomalies", () => {
  const logsDir = mkdtempSync(path.join(os.tmpdir(), "sandcastle-diag-"));
  try {
    const tracer = new RunTracer(logsDir, true);
    const logCfg = tracer.sandboxLogging(1, "merge");
    assert.equal(logCfg.type, "file");
    assert.equal(logCfg.verbose, true);
    assert.ok(logCfg.path.includes("c1-merge.log"));

    tracer.recordSpan({ cycle: 1, phase: "planner", outcome: "pass", durationMs: 1200, detail: "picked 2, dropped 1" });
    tracer.recordSpan({ cycle: 1, sliceId: "feat/01", phase: "implement", outcome: "pass", durationMs: 4500 });
    tracer.recordSpan({ cycle: 1, phase: "merge", outcome: "pass", durationMs: 2100, detail: "merged 2 branches" });
    tracer.recordSpan({
      cycle: 1,
      phase: "post_merge_audit",
      outcome: "rollback",
      durationMs: 1800,
      detail: "dropped requirement from feat/01",
    });

    const latest = resolveLatestTraceFile(logsDir);
    assert.equal(latest, tracer.traceFile);
    const spans = loadTraceSpans(tracer.traceFile);
    assert.equal(spans.length, 4);

    const summary = summarizeTrace(spans);
    assert.equal(summary.totalSpans, 4);
    assert.equal(summary.totalDurationMs, 9600);
    assert.equal(summary.anomalies.length, 1);
    assert.equal(summary.mergeAndAuditVerdicts.length, 2);

    const report = formatDiagnoseReport(tracer.traceFile, spans);
    assert.match(report, /Sandcastle Post-Run Autopsy/u);
    assert.match(report, /post_merge_audit/u);
    assert.match(report, /ROLLBACK/u);
    assert.match(report, /dropped requirement from feat\/01/u);
  } finally {
    rmSync(logsDir, { recursive: true, force: true });
  }
});

test("PR #71: computeProjectAccounting computes active vs summed time and isolates malformed/negative intervals", () => {
  const spans = [
    // Two overlapping 60s spans (summed = 120s, non-overlapping active = 90s)
    { runId: "r1", timestamp: "2026-12-01T10:01:00.000Z", cycle: 1, phase: "implement" as const, outcome: "pass" as const, durationMs: 60_000 },
    { runId: "r1", timestamp: "2026-12-01T10:01:30.000Z", cycle: 1, phase: "review" as const, outcome: "fail" as const, durationMs: 60_000 },
    // Reversed / malformed negative duration (-263ms) -> isolated, NOT crashing or corrupting sums
    { runId: "r1", timestamp: "2026-12-01T10:02:00.000Z", cycle: 1, phase: "merge" as const, outcome: "pass" as const, durationMs: -263 },
  ];
  const acc = computeProjectAccounting(spans);
  assert.equal(acc.summedMs, 120_000);
  assert.equal(acc.activeMs, 90_000);
  assert.equal(acc.malformedIntervals, 1);
  assert.equal(acc.mergedCycles, 1);
  assert.equal(acc.stopCounts["review:fail"], 1);

  const text = formatAccountingReport("trace.jsonl", spans);
  assert.match(text, /Malformed intervals: 1/u);
  assert.match(text, /Active wall time:\s+1\.5 min/u);
});

test("sanitizeAndCompactLog and projectLogToMemory strip ANSI, redact secrets/emails, collapse repeats, and keep raw logs intact", () => {
  const raw = [
    "\x1B[31mERROR:\x1B[0m auth failed with sk-secret1234567890abcdef and Bearer eyJhbGciOiJIUzI1NiJ9.payload",
    "contact admin@example.com or set api_key=super_secret_value_99",
    "polling status...",
    "polling status...",
    "polling status...",
    "pytest failed: AssertionError in test_demo",
  ].join("\n");

  const compact = sanitizeAndCompactLog(raw);
  assert.doesNotMatch(compact, /\x1B\[/u);
  assert.doesNotMatch(compact, /sk-secret1234567890abcdef/u);
  assert.doesNotMatch(compact, /eyJhbGciOiJIUzI1NiJ9/u);
  assert.doesNotMatch(compact, /super_secret_value_99/u);
  assert.doesNotMatch(compact, /admin@example\.com/u);
  assert.match(compact, /\[REDACTED\]/u);
  assert.match(compact, /\[REDACTED_EMAIL\]/u);
  assert.match(compact, /\.\.\. \(repeated 3x\)/u);
  assert.match(compact, /pytest failed: AssertionError in test_demo/u);

  const logsDir = mkdtempSync(path.join(os.tmpdir(), "sandcastle-mem-"));
  try {
    const rawLog = path.join(logsDir, "trace-1-c1-implement.log");
    writeFileSync(rawLog, raw, "utf8");
    writeFileSync(path.join(logsDir, "empty.log"), "   \n", "utf8");

    const singleOut = projectLogToMemory(rawLog);
    assert.ok(singleOut);
    assert.ok(singleOut.endsWith(path.join("memory", "trace-1-c1-implement.txt")));
    const projected = readFileSync(singleOut, "utf8");
    assert.match(projected, /^# Source: /u);
    assert.match(projected, /pytest failed: AssertionError in test_demo/u);
    // Raw log must remain completely untouched
    assert.equal(readFileSync(rawLog, "utf8"), raw);

    assert.equal(projectAllLogsToMemory(logsDir), 1);
    assert.equal(projectLogToMemory(path.join(logsDir, "missing.log")), null);
  } finally {
    rmSync(logsDir, { recursive: true, force: true });
  }
});

test("sanitizeAndCompactLog redacts env vars, JSON secrets, PEM keys, JWTs, and basic-auth URLs", () => {
  const raw = [
    "OPENAI_API_KEY=sk_live_env_secret_123456",
    "GITHUB_TOKEN=gh_custom_token_value_99",
    "AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    "DB_PASSWORD=super_db_password_42",
    '{"api_key": "json_secret_value_88", "token": "json_tok_777777"}',
    "https://deploy:my_url_pass@example.internal/repo.git",
    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
    "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAsecretkeymaterial\n-----END RSA PRIVATE KEY-----",
  ].join("\n");

  const compact = sanitizeAndCompactLog(raw);
  for (const leaked of [
    "sk_live_env_secret_123456",
    "gh_custom_token_value_99",
    "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    "super_db_password_42",
    "json_secret_value_88",
    "json_tok_777777",
    "my_url_pass",
    "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
    "MIIEowIBAAKCAQEAsecretkeymaterial",
  ]) {
    assert.equal(compact.includes(leaked), false, `Expected secret to be redacted: ${leaked}`);
  }
  assert.match(compact, /\[REDACTED_PRIVATE_KEY\]/u);
  assert.match(compact, /\[REDACTED_JWT\]/u);
});

test("P1 regression: RunTracer reuses shared SANDCASTLE_TRACE_FILE without overwriting latest-trace.txt", () => {
  const logsDir = mkdtempSync(path.join(os.tmpdir(), "sandcastle-shared-trace-"));
  const prevEnv = process.env["SANDCASTLE_TRACE_FILE"];
  try {
    delete process.env["SANDCASTLE_TRACE_FILE"];
    const rootTracer = new RunTracer(logsDir, false);
    rootTracer.recordSpan({ cycle: 1, sliceId: "feat/01", phase: "implement", outcome: "pass", durationMs: 1000 });

    process.env["SANDCASTLE_TRACE_FILE"] = rootTracer.traceFile;
    const childTracer = new RunTracer(logsDir, false);
    childTracer.recordSpan({ cycle: 1, sliceId: "feat/01", phase: "merge", outcome: "pass", durationMs: 500 });

    assert.equal(childTracer.traceFile, rootTracer.traceFile);
    assert.equal(resolveLatestTraceFile(logsDir), rootTracer.traceFile);
    const spans = loadTraceSpans(rootTracer.traceFile);
    assert.equal(spans.length, 2);
  } finally {
    if (prevEnv === undefined) delete process.env["SANDCASTLE_TRACE_FILE"];
    else process.env["SANDCASTLE_TRACE_FILE"] = prevEnv;
    rmSync(logsDir, { recursive: true, force: true });
  }
});
