/**
 * Deterministic Workflow Coach (`.sandcastle/coach.ts`).
 *
 * ZERO LLM calls, <100ms runtime. Inspects live local workspace signals:
 *   - Pending `.sandcastle/logs/ATTENTION_NEEDED.md` or `ready-for-human` slices
 *   - Latest PM HTML reports under `.sandcastle/logs/reports/`
 *   - Local tracker counts (`ready-for-human`, `needs-triage`, `ready-for-agent`)
 *   - Git branch safety (`main` + `src/` edits), processor changes, stale branches
 *
 * Outputs 2-5 prioritized, copy-pasteable next steps + exact report paths.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { countLocalTicketsByStatus, normalizeRepoCwd, resolvePythonBin } from "./resilience.js";
import { countOpenScopeDiscoveries } from "./scope-guard.js";

export type NudgePriority = "urgent" | "recommended" | "tip";

export interface CoachNudge {
  readonly priority: NudgePriority;
  readonly title: string;
  readonly detail: string;
  readonly command?: string;
  readonly filePath?: string;
}

const CONTEXTUAL_TIPS: readonly { readonly pattern: RegExp; readonly tip: string }[] = [
  {
    pattern: /\b(error|bug|crash|fail|broken|report|upstream)\b/iu,
    tip: 'Hit a harness bug? Draft an anonymized, issue-only upstream report: `python scripts/upstream_report.py --kind bug --title "..." --summary "..." --include-latest-trace`.',
  },
  {
    pattern: /\b(slow|timing|diagnose|autopsy|merge|audit|trace|verbose)\b/iu,
    tip: "Want X-ray timings & Merger/Reviewer verdicts? Run `npm --prefix .sandcastle run diagnose`.",
  },
  {
    pattern: /\b(install|setup|onboard|work|prereq|docker|env)\b/iu,
    tip: "Setting up a fresh machine? Run `python scripts/setup.py --check-only` first (zero changes, exact fix hints), then `python scripts/setup.py`.",
  },
  {
    pattern: /\b(bloat|dead|unused|duplicate|size|clean)\b/iu,
    tip: "Keep the repo lean with `python scripts/anti_bloat_guard.py --full` (file-size caps + vulture + knip + jscpd).",
  },
  {
    pattern: /\b(security|secret|sast|symbolic|fuzz|adversarial|scan)\b/iu,
    tip: "Hard-scan diffs for secrets, SAST anti-patterns, 100% diff-cover & Z3 counterexamples: `python scripts/adversarial_scan.py --base main`.",
  },
  {
    pattern: /\b(adrs?|anomal(?:y|ies)|quirks?|jira|history|workaround)\b/iu,
    tip: "Need ADRs for legacy code quirks? Run `python scripts/adr_miner.py mine` (optional `--jira-export`), review drafts, then `approve` to auto-enforce via `Applies-to:`.",
  },
  {
    pattern: /\b(refactor|legacy|monolith|cassette|migrate)\b/iu,
    tip: "Refactoring legacy scripts? Freeze baseline debt via `python scripts/ratchet.py --init` and pin SDK behavior with Multi-Round Case Cassettes.",
  },
  {
    pattern: /\b(new|feature|design|architecture|prior|research|spec|prototype)\b/iu,
    tip: "Unclear architecture? Run a 3-variant `[P]` Parallel Prototype: `npm --prefix .sandcastle run prototype -- --slug <name> --brief \"...\"`.",
  },
];

export function pickContextualTip(
  contextPrompt?: string,
  seed = Math.floor(Date.now() / 60_000),
): string {
  const text = contextPrompt?.trim() ?? "";
  if (text.length > 0) {
    const matched = CONTEXTUAL_TIPS.find((entry) => entry.pattern.test(text));
    if (matched) return matched.tip;
  }
  const idx = Math.abs(seed) % CONTEXTUAL_TIPS.length;
  return CONTEXTUAL_TIPS[idx]!.tip;
}

export interface WorkspaceCoachSignals {
  readonly currentBranch: string;
  readonly modifiedFiles: readonly string[];
  readonly staleWorkBranches: number;
  readonly openHumanTickets: number;
  readonly openTriageTickets: number;
  readonly openReadyTickets: number;
  readonly latestReportPath: string | null;
  readonly latestReportAgeHours: number | null;
  readonly attentionFileExists?: boolean;
  readonly connectedReminders?: readonly string[];
  readonly pendingAdrDrafts?: number;
  readonly openScopeDiscoveries?: number;
  readonly scopeDiscoveryFiles?: readonly string[];
}

function safeGit(args: readonly string[], cwd = process.cwd()): string {
  try {
    return execFileSync("git", [...args], { cwd, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
  } catch {
    return "";
  }
}

function findLatestReport(logsDir: string): { path: string; ageHours: number } | null {
  const reportsDir = path.join(logsDir, "reports");
  if (!existsSync(reportsDir)) return null;
  const htmlFiles = readdirSync(reportsDir)
    .filter((f) => f.endsWith(".html"))
    .map((f) => {
      const full = path.join(reportsDir, f);
      return { rel: path.join(".sandcastle", "logs", "reports", f), mtimeMs: statSync(full).mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (htmlFiles.length === 0) return null;
  const newest = htmlFiles[0]!;
  return {
    path: newest.rel.replaceAll("\\", "/"),
    ageHours: Math.max(0, Number(((Date.now() - newest.mtimeMs) / 3_600_000).toFixed(1))),
  };
}

function detectConnectedReminders(modifiedFiles: readonly string[], pythonBin: string, cwd: string): string[] {
  if (modifiedFiles.length === 0) return [];
  try {
    const out = execFileSync(
      pythonBin,
      ["scripts/arch_map.py", "--impact", "--json", "--files", ...modifiedFiles],
      { cwd, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] },
    );
    const parsed = JSON.parse(out) as { suggestions?: { file: string; check_callers?: string[] }[] };
    return (parsed.suggestions ?? []).flatMap((s) => s.check_callers ?? []).slice(0, 6);
  } catch {
    return [];
  }
}

export function collectWorkspaceSignals(cwd = process.cwd()): WorkspaceCoachSignals {
  const pythonBin = resolvePythonBin(cwd);
  const logsDir = path.join(cwd, ".sandcastle", "logs");
  const currentBranch = safeGit(["rev-parse", "--abbrev-ref", "HEAD"], cwd) || "unknown";
  const porcelain = safeGit(["status", "--porcelain"], cwd);
  const modifiedFiles = porcelain
    .split(/\r?\n/u)
    .map((l) => l.slice(3).trim())
    .filter(Boolean);
  const branchLines = safeGit(["branch", "--list", "sandcastle/*", "prototype/*"], cwd)
    .split(/\r?\n/u)
    .map((b) => b.trim())
    .filter(Boolean);

  const openHumanTickets = Math.max(0, countLocalTicketsByStatus("ready-for-human", pythonBin, cwd));
  const openTriageTickets = Math.max(0, countLocalTicketsByStatus("needs-triage", pythonBin, cwd));
  const openReadyTickets = Math.max(0, countLocalTicketsByStatus("ready-for-agent", pythonBin, cwd));
  const latestReport = findLatestReport(logsDir);
  const adrDraftsDir = path.join(cwd, "docs", "adr", "drafts");
  const pendingAdrDrafts = existsSync(adrDraftsDir)
    ? readdirSync(adrDraftsDir).filter((f) => f.endsWith(".md")).length
    : 0;

  const scopeDiscoveries = countOpenScopeDiscoveries(cwd);
  return {
    currentBranch,
    modifiedFiles,
    staleWorkBranches: branchLines.length,
    openHumanTickets,
    openTriageTickets,
    openReadyTickets,
    latestReportPath: latestReport?.path ?? null,
    latestReportAgeHours: latestReport?.ageHours ?? null,
    attentionFileExists: existsSync(path.join(logsDir, "ATTENTION_NEEDED.md")),
    connectedReminders: detectConnectedReminders(modifiedFiles, pythonBin, cwd),
    pendingAdrDrafts,
    openScopeDiscoveries: scopeDiscoveries.count,
    scopeDiscoveryFiles: scopeDiscoveries.files,
  };
}

export function buildCoachNudges(signals: WorkspaceCoachSignals): CoachNudge[] {
  const nudges: CoachNudge[] = [];

  if (signals.openHumanTickets > 0 || signals.attentionFileExists) {
    nudges.push({
      priority: "urgent",
      title: `Resolve ${signals.openHumanTickets || 1} human-escalated slice(s) / pending decision`,
      detail:
        "Inspect `.sandcastle/logs/ATTENTION_NEEDED.md` or the saved Decision Brief, then send a Temporal signal to resume.",
      command: "python scripts/local_tracker.py board",
    });
  }

  const dirtySrcOnMain =
    (signals.currentBranch === "main" || signals.currentBranch === "master") &&
    signals.modifiedFiles.some((f) => f.startsWith("src/"));
  if (dirtySrcOnMain) {
    nudges.push({
      priority: "urgent",
      title: "Move uncommitted src/ edits off main",
      detail: "Direct edits to src/ on main are blocked by branch_guard and prevent clean Sandcastle runs.",
      command: "git checkout -b feat/<slug>",
    });
  }

  if (signals.latestReportPath && (signals.latestReportAgeHours ?? 999) <= 24) {
    nudges.push({
      priority: "recommended",
      title: "Review latest PM HTML report (1-click Jira Copy ready)",
      detail: `Generated ${signals.latestReportAgeHours}h ago — open in any browser to inspect outcomes & Decision Briefs.`,
      filePath: signals.latestReportPath,
    });
  }

  if ((signals.openScopeDiscoveries ?? 0) >= 2) {
    nudges.push({
      priority: "recommended",
      title: `${signals.openScopeDiscoveries} new scope discoveries surfaced — consider a 5-min mid-project $grill-me`,
      detail: `Review uncovered depth in ${(signals.scopeDiscoveryFiles ?? []).join(", ") || ".scratch/*/scope-discoveries.md"} and either promote to REQ-* or bound in OUT-*.`,
      filePath: signals.scopeDiscoveryFiles?.[0],
    });
  }

  if ((signals.pendingAdrDrafts ?? 0) > 0) {
    nudges.push({
      priority: "recommended",
      title: `Reconcile ${signals.pendingAdrDrafts} mined ADR draft(s)`,
      detail: "Run a quick `$grill-me` over `docs/adr/drafts/*.md`, then approve or reject.",
      command: "python scripts/adr_miner.py approve <draft.md>",
    });
  }

  if (signals.modifiedFiles.some((f) => f.startsWith("src/app/processors/"))) {
    nudges.push({
      priority: "recommended",
      title: "Run deep Hypothesis fuzzing on modified processor rules",
      detail: "You modified src/app/processors/ — stress-test fail-closed edge cases before merging.",
      command: "HYPOTHESIS_PROFILE=deep python scripts/check.py",
    });
  }

  if (signals.openReadyTickets > 0 && signals.openHumanTickets === 0) {
    nudges.push({
      priority: "recommended",
      title: `${signals.openReadyTickets} slice(s) ready — launch supervised Temporal runner`,
      detail:
        "Auto-starts local Temporal server + Work-Tree UI (:8233) with deterministic Strategic locks, Top-Down Narrative Briefs, and notifications.",
      command: "npm --prefix .sandcastle run start -- --goal <slug> --concurrency 2",
    });
  }

  if (signals.openTriageTickets > 0) {
    nudges.push({
      priority: "tip",
      title: `Review ${signals.openTriageTickets} needs-triage slice(s)`,
      detail: "Promote high-ROI slices to ready-for-agent or mark low-value ones wontfix.",
      command: "python scripts/local_tracker.py board",
    });
  }

  if (signals.connectedReminders && signals.connectedReminders.length > 0) {
    nudges.push({
      priority: "tip",
      title: `Double-check ${signals.connectedReminders.length} connected component(s) for your edits`,
      detail: `Your modified files are referenced by: ${signals.connectedReminders.join(", ")}.`,
      command: "python scripts/arch_map.py --impact",
    });
  }

  if (signals.staleWorkBranches >= 4) {
    nudges.push({
      priority: "tip",
      title: `${signals.staleWorkBranches} old agent/prototype branches sitting locally`,
      detail: "Clean up merged or discarded prototype/* and sandcastle/* branches to keep git tidy.",
      command: "git branch --list 'sandcastle/*' 'prototype/*'",
    });
  }

  if (nudges.length === 0) {
    nudges.push({
      priority: "tip",
      title: "Clean slate — pick your entry point for the next task",
      detail:
        "Uncertain architecture? Run a 3-variant [P] Parallel Prototype. Clear feature? Run `$grill-me` → `$to-spec` → `$to-tickets`.",
      command: 'npm --prefix .sandcastle run prototype -- --slug next-design --brief "Compare 3 designs"',
    });
  }

  return nudges;
}

export function formatEndOfRunFooter(params: {
  readonly kind: "factory" | "goal" | "prototype";
  readonly reportPath: string;
  readonly extraCommand?: string;
}): string {
  const lines = [
    "",
    "--- Workflow Coach (Next Best Steps) ---",
    `1. Read your styled PM HTML report (1-click Copy Jira Markup): ${params.reportPath}`,
  ];
  if (params.kind === "prototype") {
    lines.push("2. Inspect the winning [P] prototype branch diff before building cleanly on a feature branch.");
  }
  if (params.extraCommand) {
    lines.push(`3. Suggested follow-up: ${params.extraCommand}`);
  }
  lines.push(`Tip: ${pickContextualTip(params.kind === "prototype" ? "prototype" : "diagnose")}`);
  return lines.join("\n");
}

export function formatCoachOutput(
  signals: WorkspaceCoachSignals,
  nudges: readonly CoachNudge[],
  contextPrompt?: string,
): string {
  const lines: string[] = [
    "",
    "=== Workflow Coach ===",
    `Branch: ${signals.currentBranch} | Slices: ${signals.openReadyTickets} ready · ${signals.openHumanTickets} needs-human · ${signals.openTriageTickets} needs-triage`,
    "",
  ];
  const tagFor = (p: NudgePriority): string =>
    p === "urgent" ? "[URGENT]" : p === "recommended" ? "[NEXT]  " : "[TIP]   ";
  for (const n of nudges) {
    lines.push(`${tagFor(n.priority)} ${n.title}`);
    lines.push(`         ${n.detail}`);
    if (n.filePath) lines.push(`         File: ${n.filePath}`);
    if (n.command) lines.push(`         Run:  ${n.command}`);
    lines.push("");
  }
  lines.push(`Workflow Tip: ${pickContextualTip(contextPrompt)}`);
  lines.push("Full guide: DEPLOY_WORKFLOW.md");
  return lines.join("\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  normalizeRepoCwd();
  const argv = process.argv.slice(2);
  const ctxIdx = argv.indexOf("--context");
  const contextPrompt = ctxIdx >= 0 ? argv[ctxIdx + 1] : undefined;
  const signals = collectWorkspaceSignals();
  const nudges = buildCoachNudges(signals);
  console.log(formatCoachOutput(signals, nudges, contextPrompt));
}
