/**
 * Goal-Completion Closeout Pipeline (`.sandcastle/goal-closeout.ts`).
 *
 * Runs automatically when a Temporal Goal finishes (`goal_complete`) — or standalone via:
 *   npm --prefix .sandcastle run closeout -- --goal <slug> [--base <ref>] [--skip-comments] [--skip-report]
 *
 * Performs two bounded, fail-safe closeout tasks:
 *   1. Concise Decision-Comments Pass: adds short "why, not what" comments to changed code,
 *      re-runs `scripts/check.py` + `scripts/test_guard.py`, and rolls back atomically on any failure.
 *   2. Extensive PM Delivery Report: generates a plain-English Markdown + styled offline HTML
 *      report (with 1-click Jira markup) detailing what was built, key decisions, verification
 *      proof, known limitations, and project accounting.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import * as sandcastle from "@ai-hero/sandcastle";
import { Output } from "@ai-hero/sandcastle";
import { z } from "zod";
import { createAgent, createDockerSandbox } from "./agent-factory.js";
import { formatAccountingReport, loadTraceSpans, resolveLatestTraceFile } from "./diagnostics.js";
import { writePmHtmlReport } from "./pm-report.js";
import { rollbackToCommitClean } from "./preflight.js";
import { normalizeRepoCwd, resolvePythonBin, withTransientRetry } from "./resilience.js";

const DEFAULT_IMAGE = process.env["SANDCASTLE_IMAGE"] ?? "sandcastle:python-codex";

export const DeliveryReportSchema = z.object({
  title: z.string().min(1),
  executiveSummary: z.string().min(1),
  whatWasBuilt: z.array(z.string().min(1)).min(1),
  keyDecisions: z
    .array(
      z.object({
        decision: z.string().min(1),
        rationale: z.string().min(1),
        tradeOff: z.string().min(1),
      }),
    )
    .default([]),
  verificationProof: z.array(z.string().min(1)).min(1),
  knownLimitationsAndNextSteps: z.array(z.string().min(1)).default([]),
});

export type DeliveryReport = z.infer<typeof DeliveryReportSchema>;

export function renderDeliveryReportMarkdown(params: {
  readonly goalId: string;
  readonly baseRef: string;
  readonly report: DeliveryReport;
  readonly commentsAdded: boolean;
  readonly accountingText: string;
}): string {
  const { goalId, baseRef, report, commentsAdded, accountingText } = params;
  const lines: string[] = [
    `# Delivery Report: ${report.title}`,
    "",
    `> **Goal:** \`${goalId}\` · **Base:** \`${baseRef}\` · **Decision Comments Pass:** ${commentsAdded ? "Applied & verified" : "Skipped / unchanged"}`,
    "",
    "## Executive Summary",
    "",
    report.executiveSummary,
    "",
    "## What Was Built",
    "",
    ...report.whatWasBuilt.map((b) => `- ${b}`),
    "",
  ];
  if (report.keyDecisions.length > 0) {
    lines.push("## Key Decisions & Rationale", "");
    for (const d of report.keyDecisions) {
      lines.push(`- **${d.decision}** — ${d.rationale} *(Trade-off: ${d.tradeOff})*`);
    }
    lines.push("");
  }
  lines.push("## Verification & Quality Proof", "", ...report.verificationProof.map((v) => `- ${v}`), "");
  if (report.knownLimitationsAndNextSteps.length > 0) {
    lines.push(
      "## Known Limitations & Recommended Next Steps",
      "",
      ...report.knownLimitationsAndNextSteps.map((n) => `- ${n}`),
      "",
    );
  }
  if (accountingText.trim()) {
    lines.push("## Project Accounting", "", "```text", accountingText.trim(), "```", "");
  }
  return lines.join("\n");
}

function tryExec(cmd: string, args: readonly string[]): string {
  try {
    return execFileSync(cmd, [...args], { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
  } catch {
    return "";
  }
}

export function resolveDefaultBaseRef(): string {
  const head = tryExec("git", ["rev-parse", "HEAD"]);
  const mergeBase = tryExec("git", ["merge-base", "HEAD", "main"]);
  if (mergeBase && mergeBase !== head) return mergeBase.slice(0, 12);
  const prev =
    tryExec("git", ["rev-parse", "--short", "HEAD~5"]) ||
    tryExec("git", ["rev-parse", "--short", "HEAD~1"]);
  return prev || "HEAD~1";
}

export interface GoalCloseoutResult {
  readonly commentsApplied: boolean;
  readonly markdownReportPath: string | null;
  readonly htmlReportPath: string | null;
}

/**
 * Mechanically verifies that a commit range (`baseSha..HEAD`) contains ZERO executable
 * Python AST changes (comments/whitespace only). Returns `{ ok: false }` if any `.py`
 * file changed AST or if any non-`.py` file was modified.
 */
export function verifyCommentOnlyDiff(
  baseSha: string,
  pythonBin: string,
  cwd = process.cwd(),
): { readonly ok: boolean; readonly detail: string } {
  const changed = execFileSync("git", ["diff", "--name-only", `${baseSha}..HEAD`], {
    cwd,
    encoding: "utf8",
  })
    .split(/\r?\n/u)
    .map((s) => s.trim())
    .filter(Boolean);
  if (changed.length === 0) return { ok: true, detail: "no changes" };
  const nonPy = changed.filter((f) => !f.endsWith(".py"));
  if (nonPy.length > 0) {
    return { ok: false, detail: `non-Python file(s) modified: ${nonPy.join(", ")}` };
  }
  const pyScript = [
    "import ast, subprocess, sys",
    "base = sys.argv[1]",
    "for rel in sys.argv[2:]:",
    "    before = subprocess.check_output(['git', 'show', f'{base}:{rel}'], text=True)",
    "    after = open(rel, encoding='utf-8').read()",
    "    if ast.dump(ast.parse(before), include_attributes=False) != ast.dump(ast.parse(after), include_attributes=False):",
    "        print(f'AST changed in {rel}')",
    "        sys.exit(1)",
  ].join("\n");
  try {
    execFileSync(pythonBin, ["-c", pyScript, baseSha, ...changed], { cwd, encoding: "utf8" });
    return { ok: true, detail: `${changed.length} Python file(s) verified comment-only via AST` };
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
}

export async function runGoalCloseout(params: {
  readonly goalId: string;
  readonly baseRef?: string;
  readonly imageName?: string;
  readonly pythonBin?: string;
  readonly skipComments?: boolean;
  readonly skipReport?: boolean;
}): Promise<GoalCloseoutResult> {
  const imageName = params.imageName ?? DEFAULT_IMAGE;
  const pythonBin = params.pythonBin ?? resolvePythonBin();
  const baseRef = params.baseRef ?? resolveDefaultBaseRef();
  let commentsApplied = false;

  // Step 1: Bounded decision-comments pass with atomic rollback if any gate fails
  if (!params.skipComments) {
    const preCommentSha = tryExec("git", ["rev-parse", "HEAD"]);
    console.log(`\n=== Goal Closeout (1/2): Concise Decision-Comments Pass (${params.goalId}) ===`);
    try {
      await sandcastle.run({
        sandbox: createDockerSandbox(imageName),
        name: `Goal Closeout Comments (${params.goalId})`,
        branchStrategy: { type: "head" },
        agent: createAgent("medium", undefined, { captureSessions: false }),
        promptFile: "./.sandcastle/goal-comments-prompt.md",
        promptArgs: { GOAL_ID: params.goalId, BASE_REF: baseRef },
        maxIterations: 2,
      });
      execFileSync(pythonBin, ["scripts/check.py"], { stdio: "inherit" });
      if (preCommentSha) {
        execFileSync(pythonBin, ["scripts/test_guard.py", "--base", preCommentSha], { stdio: "inherit" });
        const astCheck = verifyCommentOnlyDiff(preCommentSha, pythonBin);
        if (!astCheck.ok) {
          throw new Error(`Comment-only AST guard failed: ${astCheck.detail}`);
        }
      }
      commentsApplied = true;
    } catch (err) {
      console.warn(
        `  [WARN] Decision-comments pass failed verification — rolling back cleanly:`,
        err instanceof Error ? err.message : String(err),
      );
      if (preCommentSha) rollbackToCommitClean(preCommentSha);
    }
  }

  // Step 2: Extensive PM-language Delivery Report (Markdown + offline HTML + Jira markup)
  let markdownReportPath: string | null = null;
  let htmlReportPath: string | null = null;
  if (!params.skipReport) {
    console.log(`\n=== Goal Closeout (2/2): Extensive PM Delivery Report (${params.goalId}) ===`);
    const commitsSummary = tryExec("git", ["log", "--oneline", `${baseRef}..HEAD`]) || "(no commits in range)";
    const diffStat = tryExec("git", ["diff", "--stat", `${baseRef}..HEAD`]) || "(no diff stat)";
    const trackerSummary = tryExec(pythonBin, ["scripts/local_tracker.py", "board"]) || "(no local tracker board)";
    const latestTrace = resolveLatestTraceFile(path.join(process.cwd(), ".sandcastle", "logs"));
    const accountingText = latestTrace ? formatAccountingReport(latestTrace, loadTraceSpans(latestTrace)) : "";

    const reportRun = await withTransientRetry(
      () =>
        sandcastle.run({
          sandbox: createDockerSandbox(imageName),
          name: `PM Delivery Report (${params.goalId})`,
          agent: createAgent("high", undefined, { captureSessions: false }),
          promptFile: "./.sandcastle/goal-closeout-prompt.md",
          promptArgs: {
            GOAL_ID: params.goalId,
            COMMITS_SUMMARY: commitsSummary.slice(0, 6000),
            DIFF_STAT: diffStat.slice(0, 4000),
            TRACKER_SUMMARY: trackerSummary.slice(0, 4000),
            ACCOUNTING_SUMMARY: accountingText.slice(0, 3000) || "(no trace spans recorded)",
          },
          output: Output.object({ tag: "delivery_report", schema: DeliveryReportSchema, maxRetries: 0 }),
        }),
      { label: `PM Delivery Report (${params.goalId})` },
    );

    const slug = params.goalId.toLowerCase().replaceAll(/[^a-z0-9-]+/gu, "-") || "goal";
    const dateTag = new Date().toISOString().slice(0, 10);
    const reportsDir = path.join(".sandcastle", "logs", "reports");
    mkdirSync(reportsDir, { recursive: true });
    markdownReportPath = path.join(reportsDir, `delivery-${slug}-${dateTag}.md`);
    writeFileSync(
      markdownReportPath,
      renderDeliveryReportMarkdown({
        goalId: params.goalId,
        baseRef,
        report: reportRun.output,
        commentsAdded: commentsApplied,
        accountingText,
      }),
      "utf8",
    );
    htmlReportPath = writePmHtmlReport({
      kind: "goal",
      slug: `delivery-${slug}`,
      title: `Delivery Report: ${reportRun.output.title}`,
      status: "success",
      statusLabel: "DELIVERED",
      executiveSummary: reportRun.output.executiveSummary,
      metrics: [
        { label: "Goal", value: params.goalId },
        { label: "Capabilities", value: String(reportRun.output.whatWasBuilt.length) },
        { label: "Key Decisions", value: String(reportRun.output.keyDecisions.length) },
        { label: "Decision Comments", value: commentsApplied ? "Verified" : "Skipped" },
      ],
      sections: [
        { heading: "What Was Built", bullets: reportRun.output.whatWasBuilt },
        {
          heading: "Key Decisions & Rationale",
          bullets: reportRun.output.keyDecisions.map((d) => `${d.decision}: ${d.rationale} (Trade-off: ${d.tradeOff})`),
        },
        { heading: "Verification & Quality Proof", bullets: reportRun.output.verificationProof },
        ...(reportRun.output.knownLimitationsAndNextSteps.length > 0
          ? [{ heading: "Known Limitations & Next Steps", bullets: reportRun.output.knownLimitationsAndNextSteps }]
          : []),
      ],
    });
    console.log(`PM Delivery Report (Markdown): ${markdownReportPath}`);
    console.log(`PM Delivery Report (HTML):     ${htmlReportPath}`);
  }

  return { commentsApplied, markdownReportPath, htmlReportPath };
}

function readFlag(args: readonly string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  return idx >= 0 ? args[idx + 1] : undefined;
}

async function main(): Promise<void> {
  normalizeRepoCwd();
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(
      "Usage: npm --prefix .sandcastle run closeout -- --goal <slug> [--base <ref>] [--image <name>] [--skip-comments] [--skip-report]",
    );
    return;
  }
  const goalId = readFlag(args, "--goal") ?? `goal-${new Date().toISOString().slice(0, 10)}`;
  await runGoalCloseout({
    goalId,
    baseRef: readFlag(args, "--base"),
    imageName: readFlag(args, "--image"),
    skipComments: args.includes("--skip-comments"),
    skipReport: args.includes("--skip-report"),
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await main();
}
