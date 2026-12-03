/**
 * Zero-Dependency Phase Trace & Post-Run Autopsy Diagnostics (`.sandcastle/diagnostics.ts`).
 *
 * Captures structured per-phase spans (Planner, Builder, Reviewer, Fixer, Splitter,
 * Merger, Host Check, Post-Merge Cross-Slice Auditor) as lightweight JSONL under
 * `.sandcastle/logs/runs/trace-<runId>.jsonl`, and toggles Sandcastle's built-in
 * `logging: { type: "file", path, verbose }` via `SANDCASTLE_VERBOSE=1`.
 *
 * Usage:
 *   npm --prefix .sandcastle run diagnose
 *   npm --prefix .sandcastle run diagnose -- --file .sandcastle/logs/runs/trace-<id>.jsonl
 */

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { normalizeRepoCwd } from "./resilience.js";
import {
  type FailureCategory,
  classifyFailureCategory,
  computeCrossRunTrends,
  exportSpanOtlpAsync,
  formatTrendsReport,
  generateImprovementProposals,
  loadAllRunTraces,
  writeImprovementBacklog,
} from "./telemetry-trends.js";

export type PhaseName =
  | "planner"
  | "implement"
  | "verify"
  | "pow_verify"
  | "review"
  | "fix"
  | "decompose"
  | "strategist"
  | "merge"
  | "host_check"
  | "pow_merge_verify"
  | "post_merge_audit";

export type PhaseOutcome = "pass" | "fail" | "rollback" | "escalated" | "decomposed";

export interface PhaseSpan {
  readonly timestamp: string;
  readonly runId: string;
  readonly cycle: number;
  readonly sliceId?: string;
  readonly phase: PhaseName;
  readonly outcome: PhaseOutcome;
  readonly durationMs: number;
  readonly detail?: string;
  readonly logFile?: string;
  readonly failureCategory?: FailureCategory;
  readonly toolCalls?: number;
  readonly contextTokens?: number;
  readonly contextLimit?: number;
  readonly diffLines?: number;
}

export interface PhaseTimingSummary {
  readonly phase: PhaseName;
  readonly count: number;
  readonly totalMs: number;
  readonly avgMs: number;
  readonly maxMs: number;
  readonly failures: number;
}

export interface TraceSummary {
  readonly totalSpans: number;
  readonly totalDurationMs: number;
  readonly byPhase: readonly PhaseTimingSummary[];
  readonly anomalies: readonly PhaseSpan[];
  readonly mergeAndAuditVerdicts: readonly PhaseSpan[];
}

export class RunTracer {
  readonly runId: string;
  readonly logsDir: string;
  readonly traceFile: string;
  readonly verbose: boolean;

  constructor(logsDir = path.join(".sandcastle", "logs"), verbose?: boolean, existingTraceFile?: string) {
    this.logsDir = logsDir;
    this.verbose = verbose ?? process.env["SANDCASTLE_VERBOSE"] === "1";
    const runsDir = path.join(logsDir, "runs");
    mkdirSync(runsDir, { recursive: true });
    const sharedFile = existingTraceFile ?? process.env["SANDCASTLE_TRACE_FILE"];
    if (sharedFile && sharedFile.trim()) {
      this.traceFile = sharedFile.trim();
      this.runId = path.basename(this.traceFile, path.extname(this.traceFile));
      mkdirSync(path.dirname(this.traceFile), { recursive: true });
      return;
    }
    const stamp = new Date().toISOString().replaceAll(/[:.]/gu, "-");
    this.runId = `trace-${stamp}-${Math.random().toString(36).slice(2, 6)}`;
    this.traceFile = path.join(runsDir, `${this.runId}.jsonl`);
    writeFileSync(path.join(runsDir, "latest-trace.txt"), `${this.traceFile}\n`, "utf8");
  }

  phaseLogPath(cycle: number, phase: PhaseName, sliceId?: string): string {
    const slug = sliceId ? `-${sliceId.replaceAll(/[^a-zA-Z0-9_-]/gu, "_")}` : "";
    return path.join(this.logsDir, `${this.runId}-c${cycle}-${phase}${slug}.log`);
  }

  sandboxLogging(cycle: number, phase: PhaseName, sliceId?: string): {
    readonly type: "file";
    readonly path: string;
    readonly verbose: boolean;
  } {
    return { type: "file", path: this.phaseLogPath(cycle, phase, sliceId), verbose: this.verbose };
  }

  recordSpan(input: Omit<PhaseSpan, "timestamp" | "runId">): PhaseSpan {
    const failureCategory =
      input.failureCategory ?? classifyFailureCategory(input.phase, input.outcome, input.detail);
    const span: PhaseSpan = {
      timestamp: new Date().toISOString(),
      runId: this.runId,
      ...input,
      ...(failureCategory ? { failureCategory } : {}),
      durationMs: Math.max(0, Math.round(input.durationMs)),
    };
    appendFileSync(this.traceFile, `${JSON.stringify(span)}\n`, "utf8");
    exportSpanOtlpAsync(span);
    return span;
  }
}

export function resolveLatestTraceFile(logsDir = path.join(".sandcastle", "logs")): string | null {
  const pointer = path.join(logsDir, "runs", "latest-trace.txt");
  if (!existsSync(pointer)) return null;
  const target = readFileSync(pointer, "utf8").trim();
  return target && existsSync(target) ? target : null;
}

export function loadTraceSpans(traceFile: string): PhaseSpan[] {
  if (!existsSync(traceFile)) return [];
  const spans: PhaseSpan[] = [];
  for (const line of readFileSync(traceFile, "utf8").split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      spans.push(JSON.parse(trimmed) as PhaseSpan);
    } catch {
      // Ignore malformed trailing line if process was hard-killed mid-write
    }
  }
  return spans;
}

export function summarizeTrace(spans: readonly PhaseSpan[]): TraceSummary {
  const grouped = new Map<PhaseName, PhaseSpan[]>();
  for (const s of spans) {
    const list = grouped.get(s.phase) ?? [];
    list.push(s);
    grouped.set(s.phase, list);
  }
  const byPhase: PhaseTimingSummary[] = [...grouped.entries()].map(([phase, list]) => {
    const totalMs = list.reduce((sum, x) => sum + x.durationMs, 0);
    const maxMs = list.reduce((m, x) => Math.max(m, x.durationMs), 0);
    const failures = list.filter((x) => x.outcome !== "pass").length;
    return {
      phase,
      count: list.length,
      totalMs,
      avgMs: Math.round(totalMs / list.length),
      maxMs,
      failures,
    };
  });
  const totalDurationMs = spans.reduce((sum, s) => sum + s.durationMs, 0);
  const anomalies = spans.filter((s) => s.outcome !== "pass");
  const mergeAndAuditVerdicts = spans.filter(
    (s) => s.phase === "merge" || s.phase === "post_merge_audit" || s.phase === "host_check",
  );
  return { totalSpans: spans.length, totalDurationMs, byPhase, anomalies, mergeAndAuditVerdicts };
}

export function formatDiagnoseReport(traceFile: string, spans: readonly PhaseSpan[]): string {
  const summary = summarizeTrace(spans);
  const lines = [
    "",
    "=== Sandcastle Post-Run Autopsy (Diagnostics) ===",
    `Trace: ${traceFile} (${summary.totalSpans} phase spans, ${(summary.totalDurationMs / 1000).toFixed(1)}s cumulative)`,
    "",
    "Phase Timings:",
    "  PHASE               COUNT   TOTAL     AVG       MAX     NON-PASS",
  ];
  for (const p of summary.byPhase) {
    const row = [
      p.phase.padEnd(19),
      String(p.count).padStart(5),
      `${(p.totalMs / 1000).toFixed(1)}s`.padStart(8),
      `${(p.avgMs / 1000).toFixed(1)}s`.padStart(8),
      `${(p.maxMs / 1000).toFixed(1)}s`.padStart(8),
      String(p.failures).padStart(9),
    ].join("  ");
    lines.push(`  ${row}`);
  }

  if (summary.anomalies.length > 0) {
    lines.push("", "Faulty / Non-Pass Events:");
    for (const a of summary.anomalies) {
      const slice = a.sliceId ? ` [${a.sliceId}]` : "";
      lines.push(
        `  - c${a.cycle} ${a.phase}${slice} -> ${a.outcome.toUpperCase()} (${(a.durationMs / 1000).toFixed(1)}s): ${a.detail ?? "(no detail)"}`,
      );
    }
  } else {
    lines.push("", "Faulty / Non-Pass Events: none (all phases passed cleanly).");
  }

  if (summary.mergeAndAuditVerdicts.length > 0) {
    lines.push("", "Merge, Host-Check & Post-Merge Audit Verdicts:");
    for (const m of summary.mergeAndAuditVerdicts) {
      lines.push(
        `  - c${m.cycle} ${m.phase} -> ${m.outcome.toUpperCase()} (${(m.durationMs / 1000).toFixed(1)}s): ${m.detail ?? ""}`,
      );
    }
  }
  lines.push(
    "",
    "Tip: Set SANDCASTLE_VERBOSE=1 for verbatim per-phase agent stream logs under .sandcastle/logs/.",
  );
  return lines.join("\n");
}

export interface ProjectAccounting {
  readonly totalSpans: number;
  readonly summedMs: number;
  readonly activeMs: number;
  readonly malformedIntervals: number;
  readonly mergedCycles: number;
  readonly stopCounts: Readonly<Record<string, number>>;
  readonly byPhaseMs: Readonly<Record<string, number>>;
}

/**
 * Reconciles phase spans into project-level accounting (summed vs non-overlapping active time,
 * stop categories, and merged cycles), isolating negative/reversed intervals instead of crashing.
 */
export function computeProjectAccounting(spans: readonly PhaseSpan[]): ProjectAccounting {
  let summedMs = 0;
  let malformedIntervals = 0;
  let mergedCycles = 0;
  const stopCounts: Record<string, number> = {};
  const byPhaseMs: Record<string, number> = {};
  const intervals: Array<[number, number]> = [];

  for (const s of spans) {
    if (!Number.isFinite(s.durationMs) || s.durationMs < 0) {
      malformedIntervals += 1;
    } else {
      summedMs += s.durationMs;
      byPhaseMs[s.phase] = (byPhaseMs[s.phase] ?? 0) + s.durationMs;
      const endMs = Date.parse(s.timestamp);
      if (Number.isFinite(endMs)) {
        intervals.push([Math.max(0, endMs - s.durationMs), endMs]);
      }
    }
    if (s.phase === "merge" && s.outcome === "pass") mergedCycles += 1;
    if (s.outcome !== "pass") {
      const key = `${s.phase}:${s.outcome}`;
      stopCounts[key] = (stopCounts[key] ?? 0) + 1;
    }
  }

  let activeMs = summedMs;
  if (intervals.length > 0) {
    intervals.sort((a, b) => a[0] - b[0]);
    let mergedActive = 0;
    let [curStart, curEnd] = intervals[0]!;
    for (let i = 1; i < intervals.length; i++) {
      const [start, end] = intervals[i]!;
      if (start <= curEnd) {
        curEnd = Math.max(curEnd, end);
      } else {
        mergedActive += curEnd - curStart;
        curStart = start;
        curEnd = end;
      }
    }
    mergedActive += curEnd - curStart;
    activeMs = Math.round(mergedActive);
  }

  return {
    totalSpans: spans.length,
    summedMs: Math.round(summedMs),
    activeMs,
    malformedIntervals,
    mergedCycles,
    stopCounts,
    byPhaseMs,
  };
}

export function formatAccountingReport(traceFile: string, spans: readonly PhaseSpan[]): string {
  const acc = computeProjectAccounting(spans);
  const fmtMin = (ms: number): string => `${(ms / 60_000).toFixed(1)} min`;
  const lines = [
    "",
    "=== Sandcastle Project-Level Accounting ===",
    `Trace:               ${traceFile}`,
    `Summed phase time:   ${fmtMin(acc.summedMs)} (${acc.totalSpans} spans)`,
    `Active wall time:    ${fmtMin(acc.activeMs)} (concurrent work counted once)`,
    `Confirmed merges:    ${acc.mergedCycles}`,
    `Malformed intervals: ${acc.malformedIntervals}${acc.malformedIntervals > 0 ? " (isolated & excluded from sums)" : ""}`,
  ];
  const stopEntries = Object.entries(acc.stopCounts);
  if (stopEntries.length > 0) {
    lines.push("Stops & non-pass events:");
    for (const [k, v] of stopEntries) lines.push(`  - ${k}: ${v}`);
  }
  return lines.join("\n");
}

const ANSI_ESCAPE_RE = /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\))/gu;
const SECRET_PATTERNS: readonly [RegExp, string][] = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu, "[REDACTED_PRIVATE_KEY]"],
  [/\b(?:sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|gho_[A-Za-z0-9]{20,}|xox[a-zA-Z]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35})\b/gu, "[REDACTED]"],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gu, "Bearer [REDACTED]"],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/gu, "[REDACTED_JWT]"],
  [/([a-z][a-z0-9+.-]*:\/\/[^:\s/@]+:)[^@\s/]+(@)/giu, "$1[REDACTED]$2"],
  [/((?:["']?)[A-Za-z0-9_.-]*(?:api[_-]?key|token|secret|password)[A-Za-z0-9_.-]*(?:["']?)\s*[:=]\s*)(["']?)[^\s"',;}{]{6,}\2/giu, "$1[REDACTED]"],
  [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/gu, "[REDACTED_EMAIL]"],
];

/**
 * Deterministic, zero-LLM log sanitizer & compactor:
 * strips ANSI escapes, masks secrets/emails, and collapses consecutive duplicate lines.
 */
export function sanitizeAndCompactLog(rawText: string): string {
  let clean = rawText.replaceAll(ANSI_ESCAPE_RE, "");
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    clean = clean.replaceAll(pattern, replacement);
  }
  const out: string[] = [];
  let prev: string | null = null;
  let repeatCount = 0;
  const flushRepeats = (): void => {
    if (repeatCount > 1) out.push(`... (repeated ${repeatCount}x)`);
  };
  for (const rawLine of clean.split(/\r?\n/u)) {
    const line = rawLine.trimEnd();
    if (prev !== null && line === prev) {
      repeatCount += 1;
      continue;
    }
    flushRepeats();
    out.push(line);
    prev = line;
    repeatCount = 1;
  }
  flushRepeats();
  return out.join("\n").trimEnd();
}

/**
 * Projects a single raw `.log` file into a clean, ripgrep-ready `.txt` file under
 * `<logsDir>/memory/` without modifying or deleting the original raw log.
 */
export function projectLogToMemory(sourceLogPath: string, memoryDir?: string): string | null {
  if (!existsSync(sourceLogPath)) return null;
  const raw = readFileSync(sourceLogPath, "utf8");
  if (!raw.trim()) return null;
  const targetDir = memoryDir ?? path.join(path.dirname(sourceLogPath), "memory");
  mkdirSync(targetDir, { recursive: true });
  const baseName = path.basename(sourceLogPath, path.extname(sourceLogPath));
  const outPath = path.join(targetDir, `${baseName}.txt`);
  const body = `# Source: ${sourceLogPath}\n${sanitizeAndCompactLog(raw)}\n`;
  writeFileSync(outPath, body, "utf8");
  return outPath;
}

/** Projects all raw `*.log` files in `logsDir` into `<logsDir>/memory/*.txt`. */
export function projectAllLogsToMemory(logsDir: string): number {
  if (!existsSync(logsDir)) return 0;
  const memoryDir = path.join(logsDir, "memory");
  let count = 0;
  for (const entry of readdirSync(logsDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".log")) continue;
    if (projectLogToMemory(path.join(logsDir, entry.name), memoryDir)) count += 1;
  }
  return count;
}

function main(): void {
  normalizeRepoCwd();
  const argv = process.argv.slice(2);
  const fileFlagIdx = argv.indexOf("--file");
  const explicitFile = fileFlagIdx >= 0 ? argv[fileFlagIdx + 1] : undefined;
  const repoRoot =
    path.basename(process.cwd()) === ".sandcastle"
      ? path.resolve(process.cwd(), "..")
      : process.cwd();
  const logsDir = path.join(repoRoot, ".sandcastle", "logs");
  if (argv.includes("--project-memory")) {
    const count = projectAllLogsToMemory(logsDir);
    console.log(
      `Projected ${count} raw log(s) into ${path.join(logsDir, "memory")} (search with: rg -n '<term>' .sandcastle/logs/memory/)`,
    );
    return;
  }
  if (argv.includes("--trends")) {
    const runs = loadAllRunTraces(logsDir);
    const trends = computeCrossRunTrends(runs);
    const proposals = generateImprovementProposals(trends);
    const backlogPath = writeImprovementBacklog(logsDir, trends, proposals);
    console.log(formatTrendsReport(trends, proposals));
    console.log(`\nImprovement backlog updated: ${backlogPath}`);
    return;
  }
  const target = explicitFile ?? resolveLatestTraceFile(logsDir);
  if (!target) {
    console.log("No diagnostic trace found yet. Run `npm --prefix .sandcastle run start -- --goal <slug>` first.");
    return;
  }
  const spans = loadTraceSpans(target);
  console.log(argv.includes("--accounting") ? formatAccountingReport(target, spans) : formatDiagnoseReport(target, spans));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
