/**
 * Cross-Run Visibility, Deterministic Improvement Engine & Optional OTLP Export
 * (`.sandcastle/telemetry-trends.ts`).
 *
 * Scans `.sandcastle/logs/runs/trace-*.jsonl` across projects/runs to surface:
 *  - First-pass ship rate (slices shipping with zero Fixer rounds)
 *  - Per-phase duration, tool-call, and peak context % averages
 *  - Top failure categories ranked by wasted wall-clock time
 *  - Concrete, evidence-backed improvement proposals (written to `.sandcastle/logs/improvement-backlog.md`)
 *  - Optional 1-env-var OTLP HTTP span export (`OTEL_EXPORTER_OTLP_ENDPOINT`) for Phoenix/Langfuse/Jaeger
 */

import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { type PhaseName, type PhaseSpan, loadTraceSpans } from "./diagnostics.js";

export type FailureCategory =
  | "tamper_guard"
  | "mutation_or_check"
  | "pow_defect"
  | "review_blocking"
  | "scope_creep"
  | "drift_watchdog"
  | "merge_or_host"
  | "other";

export interface FailureBucket {
  readonly category: FailureCategory;
  readonly count: number;
  readonly wastedMs: number;
}

export interface PhaseMetricRollup {
  readonly phase: PhaseName;
  readonly count: number;
  readonly failures: number;
  readonly totalMs: number;
  readonly avgMs: number;
  readonly avgToolCalls: number | null;
  readonly avgContextPct: number | null;
}

export interface CrossRunTrends {
  readonly runCount: number;
  readonly totalSpans: number;
  readonly totalDurationMs: number;
  readonly totalSlices: number;
  readonly firstPassSlices: number;
  readonly firstPassRate: number | null;
  readonly byPhase: readonly PhaseMetricRollup[];
  readonly topFailures: readonly FailureBucket[];
  readonly recentFirstPassDelta: number | null;
}

export interface ImprovementProposal {
  readonly id: string;
  readonly title: string;
  readonly evidence: string;
  readonly action: string;
  readonly rgHint: string;
}

export function classifyFailureCategory(
  phase: PhaseName,
  outcome: PhaseSpan["outcome"],
  detail = "",
): FailureCategory | undefined {
  if (outcome === "pass") return undefined;
  const text = detail.toLowerCase();
  if (/test_guard|tamper/u.test(text)) return "tamper_guard";
  if (/scope|unspec_edge_case|out-of-scope/u.test(text)) return "scope_creep";
  if (/drift|watchdog|thrash|oscillat|diff_size|context/u.test(text) || outcome === "decomposed") {
    return "drift_watchdog";
  }
  if (phase === "pow_verify" || phase === "pow_merge_verify") return "pow_defect";
  if (phase === "verify" || /check\.py|mutation|pytest|ruff|coverage/u.test(text)) {
    return "mutation_or_check";
  }
  if (phase === "review") return "review_blocking";
  if (phase === "merge" || phase === "host_check" || phase === "post_merge_audit") {
    return "merge_or_host";
  }
  return "other";
}

export function loadAllRunTraces(logsDir = path.join(".sandcastle", "logs")): readonly (readonly PhaseSpan[])[] {
  const runsDir = path.join(logsDir, "runs");
  if (!existsSync(runsDir)) return [];
  const files = readdirSync(runsDir)
    .filter((f) => f.startsWith("trace-") && f.endsWith(".jsonl"))
    .sort();
  return files
    .map((f) => loadTraceSpans(path.join(runsDir, f)))
    .filter((spans) => spans.length > 0);
}

function computeSlicePassStats(spans: readonly PhaseSpan[]): { total: number; firstPass: number } {
  const bySlice = new Map<string, { hasImpl: boolean; hasFix: boolean; passed: boolean }>();
  for (const s of spans) {
    if (!s.sliceId) continue;
    const key = `${s.runId}::${s.sliceId}`;
    const entry = bySlice.get(key) ?? { hasImpl: false, hasFix: false, passed: false };
    if (s.phase === "implement") {
      entry.hasImpl = true;
      if (s.outcome === "pass") entry.passed = true;
    }
    if (s.phase === "fix") entry.hasFix = true;
    bySlice.set(key, entry);
  }
  let total = 0;
  let firstPass = 0;
  for (const entry of bySlice.values()) {
    if (!entry.hasImpl) continue;
    total += 1;
    if (entry.passed && !entry.hasFix) firstPass += 1;
  }
  return { total, firstPass };
}

export function computeCrossRunTrends(runs: readonly (readonly PhaseSpan[])[]): CrossRunTrends {
  const allSpans = runs.flat();
  const phaseMap = new Map<PhaseName, PhaseSpan[]>();
  const failureMap = new Map<FailureCategory, { count: number; wastedMs: number }>();

  let totalDurationMs = 0;
  for (const s of allSpans) {
    const dur = Number.isFinite(s.durationMs) && s.durationMs > 0 ? s.durationMs : 0;
    totalDurationMs += dur;
    const list = phaseMap.get(s.phase) ?? [];
    list.push(s);
    phaseMap.set(s.phase, list);

    const cat = s.failureCategory ?? classifyFailureCategory(s.phase, s.outcome, s.detail);
    if (cat) {
      const bucket = failureMap.get(cat) ?? { count: 0, wastedMs: 0 };
      bucket.count += 1;
      bucket.wastedMs += dur;
      failureMap.set(cat, bucket);
    }
  }

  const byPhase: PhaseMetricRollup[] = [...phaseMap.entries()].map(([phase, list]) => {
    const totalMs = list.reduce((sum, x) => sum + Math.max(0, x.durationMs), 0);
    const toolSamples = list.map((x) => x.toolCalls).filter((n): n is number => typeof n === "number");
    const ctxSamples = list
      .filter((x) => typeof x.contextTokens === "number" && typeof x.contextLimit === "number" && x.contextLimit > 0)
      .map((x) => (x.contextTokens! / x.contextLimit!) * 100);
    return {
      phase,
      count: list.length,
      failures: list.filter((x) => x.outcome !== "pass").length,
      totalMs,
      avgMs: Math.round(totalMs / list.length),
      avgToolCalls: toolSamples.length > 0 ? Math.round(toolSamples.reduce((a, b) => a + b, 0) / toolSamples.length) : null,
      avgContextPct: ctxSamples.length > 0 ? Math.round(ctxSamples.reduce((a, b) => a + b, 0) / ctxSamples.length) : null,
    };
  });

  const topFailures: FailureBucket[] = [...failureMap.entries()]
    .map(([category, v]) => ({ category, count: v.count, wastedMs: v.wastedMs }))
    .sort((a, b) => b.wastedMs - a.wastedMs || b.count - a.count);

  const sliceStats = computeSlicePassStats(allSpans);
  const firstPassRate = sliceStats.total > 0 ? Math.round((sliceStats.firstPass / sliceStats.total) * 100) : null;

  let recentFirstPassDelta: number | null = null;
  if (runs.length >= 2) {
    const mid = Math.floor(runs.length / 2);
    const prior = computeSlicePassStats(runs.slice(0, mid).flat());
    const recent = computeSlicePassStats(runs.slice(mid).flat());
    if (prior.total > 0 && recent.total > 0) {
      recentFirstPassDelta = Math.round((recent.firstPass / recent.total - prior.firstPass / prior.total) * 100);
    }
  }

  return {
    runCount: runs.length,
    totalSpans: allSpans.length,
    totalDurationMs,
    totalSlices: sliceStats.total,
    firstPassSlices: sliceStats.firstPass,
    firstPassRate,
    byPhase,
    topFailures,
    recentFirstPassDelta,
  };
}

const FAILURE_ACTIONS: Record<FailureCategory, { title: string; action: string; rgHint: string }> = {
  tamper_guard: {
    title: "Stop recurring test_guard tampering blocks",
    action: "Strengthen test-preservation rule in `.sandcastle/implement-prompt.md` and keep test targets explicit in tickets.",
    rgHint: "rg -n 'test_guard|tamper' .sandcastle/logs/memory/",
  },
  mutation_or_check: {
    title: "Reduce check.py / mutation gate failures before handoff",
    action: "Ensure Builders run `python scripts/check.py` (including mutation survivors) before committing.",
    rgHint: "rg -n 'Mutation|FAIL|AssertionError' .sandcastle/logs/memory/",
  },
  pow_defect: {
    title: "Address recurring Proof-of-Work runtime defects",
    action: "Add explicit edge-case acceptance criteria in `$to-tickets` so Builders cover runtime probes upfront.",
    rgHint: "rg -n 'defect_found|Traceback' .sandcastle/logs/memory/",
  },
  review_blocking: {
    title: "Lower Independent Reviewer rejection rate",
    action: "Inspect recurring Reviewer blocking themes and promote the top rule into `AGENTS.md` or `implement-prompt.md`.",
    rgHint: "rg -n 'blockingIssues|approved.*false' .sandcastle/logs/memory/",
  },
  scope_creep: {
    title: "Tighten upfront Out-of-Scope (OUT-*) boundaries",
    action: "Add recurring uncovered edge cases to `docs/specs/TEMPLATE.md` so `$grill-me` bounds them before coding starts.",
    rgHint: "rg -n 'unspec_edge_case|scope' .sandcastle/logs/memory/",
  },
  drift_watchdog: {
    title: "Right-size tickets to prevent DriftWatchdog aborts/splits",
    action: "Reduce target diff size in `$to-tickets` (aim <= 150 lines, <= 2 files) so slices finish inside tool/context budgets.",
    rgHint: "rg -n 'DRIFT|thrash|diff_size|context' .sandcastle/logs/memory/",
  },
  merge_or_host: {
    title: "Eliminate host-vs-Docker merge rollbacks",
    action: "Audit conflicting slice file ownership in `$to-tickets` and verify Docker vs. host Python parity.",
    rgHint: "rg -n 'Host-Only|ROLLBACK|CONFLICT' .sandcastle/logs/memory/",
  },
  other: {
    title: "Investigate unclassified non-pass phase failures",
    action: "Inspect recent error traces in `.sandcastle/logs/memory/` to categorize and guard the root cause.",
    rgHint: "rg -n 'ERROR|Exception|failed' .sandcastle/logs/memory/",
  },
};

export function generateImprovementProposals(trends: CrossRunTrends): ImprovementProposal[] {
  const proposals: ImprovementProposal[] = [];

  for (const f of trends.topFailures.slice(0, 2)) {
    if (f.count < 2) continue;
    const guide = FAILURE_ACTIONS[f.category];
    proposals.push({
      id: `fail-${f.category}`,
      title: guide.title,
      evidence: `${f.count} non-pass event(s), ${(f.wastedMs / 60_000).toFixed(1)} min spent in category '${f.category}'.`,
      action: guide.action,
      rgHint: guide.rgHint,
    });
  }

  for (const p of trends.byPhase) {
    if ((p.phase === "implement" || p.phase === "fix") && p.avgContextPct !== null && p.avgContextPct >= 65) {
      proposals.push({
        id: `ctx-${p.phase}`,
        title: `Lower peak context usage during ${p.phase}`,
        evidence: `Average peak context reached ${p.avgContextPct}% across ${p.count} ${p.phase} run(s).`,
        action: "Shrink slice scope in `$to-tickets` so agents stay well inside the smart-zone context ceiling.",
        rgHint: `rg -n 'context|token' .sandcastle/logs/memory/`,
      });
    }
    if (
      p.phase !== "implement" &&
      p.count >= 2 &&
      trends.totalDurationMs > 0 &&
      p.totalMs / trends.totalDurationMs >= 0.35
    ) {
      const share = Math.round((p.totalMs / trends.totalDurationMs) * 100);
      proposals.push({
        id: `bottleneck-${p.phase}`,
        title: `Trim wall-clock bottleneck in '${p.phase}' phase`,
        evidence: `'${p.phase}' consumed ${share}% of cumulative run time (${(p.avgMs / 1000).toFixed(1)}s avg over ${p.count} runs).`,
        action: `Audit '${p.phase}' prompt/commands for redundant checks or unnecessary container work.`,
        rgHint: `rg -n '${p.phase}' .sandcastle/logs/memory/`,
      });
    }
  }

  return proposals;
}

export function formatTrendsReport(trends: CrossRunTrends, proposals: readonly ImprovementProposal[]): string {
  if (trends.runCount === 0) {
    return "No diagnostic traces found under .sandcastle/logs/runs/ yet.";
  }
  const fpText =
    trends.firstPassRate !== null
      ? `${trends.firstPassRate}% (${trends.firstPassSlices}/${trends.totalSlices} slices)`
      : "n/a";
  const deltaText =
    trends.recentFirstPassDelta !== null
      ? ` (${trends.recentFirstPassDelta >= 0 ? "+" : ""}${trends.recentFirstPassDelta} pts recent vs. prior)`
      : "";
  const lines = [
    "",
    "=== Sandcastle Cross-Run Visibility & Improvement Trends ===",
    `Runs analyzed:     ${trends.runCount} (${trends.totalSpans} spans, ${(trends.totalDurationMs / 60_000).toFixed(1)} min cumulative)`,
    `First-pass rate:   ${fpText}${deltaText}`,
    "",
    "Phase Averages:",
    "  PHASE               RUNS   FAILS    AVG TIME   AVG TOOLS   AVG CTX%",
  ];
  for (const p of trends.byPhase) {
    lines.push(
      `  ${p.phase.padEnd(19)}  ${String(p.count).padStart(4)}  ${String(p.failures).padStart(6)}  ${`${(p.avgMs / 1000).toFixed(1)}s`.padStart(10)}  ${(p.avgToolCalls !== null ? String(p.avgToolCalls) : "-").padStart(10)}  ${(p.avgContextPct !== null ? `${p.avgContextPct}%` : "-").padStart(9)}`,
    );
  }
  if (trends.topFailures.length > 0) {
    lines.push("", "Top Failure Categories (by wasted time):");
    for (const f of trends.topFailures) {
      lines.push(`  - ${f.category}: ${f.count}x (${(f.wastedMs / 60_000).toFixed(1)} min)`);
    }
  }
  if (proposals.length > 0) {
    lines.push("", "Automated Improvement Proposals (evidence-backed):");
    for (const pr of proposals) {
      lines.push(`  - [${pr.id}] ${pr.title}`);
      lines.push(`    Evidence: ${pr.evidence}`);
      lines.push(`    Action:   ${pr.action}`);
      lines.push(`    Inspect:  ${pr.rgHint}`);
    }
  } else {
    lines.push("", "Automated Improvement Proposals: none triggered yet (keep collecting runs).");
  }
  return lines.join("\n");
}

export function writeImprovementBacklog(
  logsDir: string,
  trends: CrossRunTrends,
  proposals: readonly ImprovementProposal[],
): string {
  mkdirSync(logsDir, { recursive: true });
  const outPath = path.join(logsDir, "improvement-backlog.md");
  const md = [
    "# Sandcastle Improvement Backlog (Auto-Generated)",
    "",
    `> Updated: ${new Date().toISOString()} | Runs analyzed: ${trends.runCount} | First-pass rate: ${trends.firstPassRate !== null ? `${trends.firstPassRate}%` : "n/a"}`,
    "",
    ...(proposals.length > 0
      ? proposals.flatMap((p) => [
          `## ${p.title}`,
          `- **Evidence:** ${p.evidence}`,
          `- **Recommended Action:** ${p.action}`,
          `- **Inspect Raw Memory:** \`${p.rgHint}\``,
          "",
        ])
      : ["No recurring failure patterns crossed improvement thresholds yet.", ""]),
  ].join("\n");
  writeFileSync(outPath, md, "utf8");
  return outPath;
}

/**
 * Optional 1-env-var OTLP HTTP JSON exporter (`OTEL_EXPORTER_OTLP_ENDPOINT`).
 * Completely inert when unset; fire-and-forget when enabled (Arize Phoenix, Langfuse, Jaeger, Tempo).
 */
export function exportSpanOtlpAsync(span: PhaseSpan): void {
  const endpoint = process.env["OTEL_EXPORTER_OTLP_ENDPOINT"]?.trim();
  if (!endpoint) return;
  const endNs = BigInt(Date.parse(span.timestamp) || Date.now()) * 1_000_000n;
  const startNs = endNs - BigInt(Math.max(0, Math.round(span.durationMs))) * 1_000_000n;
  const traceId = span.runId.replaceAll(/[^a-f0-9]/giu, "").padEnd(32, "0").slice(0, 32).toLowerCase();
  const spanId = Math.random().toString(16).slice(2).padEnd(16, "0").slice(0, 16);
  const url = endpoint.endsWith("/v1/traces") ? endpoint : `${endpoint.replace(/\/+$/u, "")}/v1/traces`;
  const payload = {
    resourceSpans: [
      {
        resource: { attributes: [{ key: "service.name", value: { stringValue: "sandcastle-workflow" } }] },
        scopeSpans: [
          {
            spans: [
              {
                traceId,
                spanId,
                name: span.sliceId ? `${span.phase}:${span.sliceId}` : span.phase,
                startTimeUnixNano: startNs.toString(),
                endTimeUnixNano: endNs.toString(),
                status: { code: span.outcome === "pass" ? 1 : 2, message: span.detail ?? "" },
                attributes: [
                  { key: "sandcastle.phase", value: { stringValue: span.phase } },
                  { key: "sandcastle.outcome", value: { stringValue: span.outcome } },
                  ...(span.sliceId ? [{ key: "sandcastle.slice_id", value: { stringValue: span.sliceId } }] : []),
                  ...(span.toolCalls !== undefined ? [{ key: "sandcastle.tool_calls", value: { intValue: String(span.toolCalls) } }] : []),
                ],
              },
            ],
          },
        ],
      },
    ],
  };
  void fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  }).catch(() => {
    // Non-fatal: OTLP collector being offline must never break a workflow run
  });
}
