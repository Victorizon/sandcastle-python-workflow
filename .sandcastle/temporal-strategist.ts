/**
 * Tactical-vs-Strategic Router & Top-Down Executive Briefing activity for Temporal workflows.
 *
 * Enforces a hard safety boundary:
 *   - ANY `classification === "strategic"` -> ALWAYS `creative_requires_approval` (pauses for user).
 *   - `autonomous_safe` -> ONLY `tactical` + (`retry_with_repro` | `split`) + `budgetRemaining > 0`.
 *   - Whenever routing to the user, writes a readable 1-page Top-Down HTML Decision Brief
 *     (Main Goal -> Journey Progress -> Plain-English Problem -> Options & Signal Commands).
 */

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import * as sandcastle from "@ai-hero/sandcastle";
import { Output } from "@ai-hero/sandcastle";
import { z } from "zod";
import { createAgent, createDockerSandbox } from "./agent-factory.js";
import { writePmHtmlReport } from "./pm-report.js";
import { detectScopeCreepFindings } from "./scope-guard.js";
import type {
  FindingRecord,
  StrategistProposal,
  TrackerTicketSnapshot,
} from "./temporal-types.js";

const StrategistSchema = z.object({
  classification: z.enum(["tactical", "strategic"]).default("strategic"),
  mode: z.enum(["autonomous_safe", "creative_requires_approval"]),
  recommendedAction: z.enum([
    "retry_with_repro",
    "split",
    "approve_diff_exception",
    "approve_as_is",
    "custom_proposal",
  ]),
  rationale: z.string().min(1),
  reproOrHint: z.string().optional(),
  creativeSteps: z.array(z.string().min(1)).default([]),
  narrative: z
    .object({
      mainGoal: z.string().min(1),
      journeyProgress: z.string().min(1),
      plainEnglishProblem: z.string().min(1),
      options: z
        .array(
          z.object({
            label: z.string().min(1),
            tradeOff: z.string().min(1),
            signalAction: z.enum([
              "approve_as_is",
              "approve_diff_exception",
              "retry_with_hint",
              "split",
              "skip",
              "abort",
            ]),
            hint: z.string().optional(),
          }),
        )
        .default([]),
    })
    .optional(),
});

const STRATEGIC_SIGNAL_RE =
  /\b(public api|public interface|schema|breaking change|contract|adr-\d+|docs\/adr|ambiguous|unclear spec|trade-?off|disagree|host=.*docker=|python 3\.\d+.*python 3\.\d+)\b/iu;

export interface DeterministicClassification {
  readonly forcedStrategic: boolean;
  readonly lockReasons: readonly string[];
}

/**
 * Deterministic Tactical-vs-Strategic lock evaluated in code BEFORE the Strategist LLM runs.
 * If ANY lock fires, the stop is hard-locked as `"strategic"` (always pauses for human approval);
 * the LLM cannot override a deterministic Strategic lock.
 */
export function classifyStopDeterministically(params: {
  readonly reason: string;
  readonly openFindings: readonly FindingRecord[];
  readonly budgetRemaining: number;
}): DeterministicClassification {
  const lockReasons: string[] = [];
  const { reason, openFindings, budgetRemaining } = params;

  if (budgetRemaining <= 0) {
    lockReasons.push("Lineage recovery budget exhausted (0 remaining).");
  }
  if (/\b(tamper|test_guard\.py)\b/iu.test(reason)) {
    lockReasons.push("Strict test/harness tamper lock triggered.");
  }
  if (/diff-size-only/iu.test(reason)) {
    lockReasons.push("Diff-size-only stop requires an explicit human policy exception or split decision.");
  }
  if (/upfront strategic router/iu.test(reason)) {
    lockReasons.push("Upfront Strategic Router flagged unresolved decision language or contract edits.");
  }
  const repeated = openFindings.filter((f) => f.seenCount >= 2);
  if (repeated.length > 0) {
    lockReasons.push(
      `Repeated finding survived prior Fixer pass (${repeated.map((f) => f.id).join(", ")}) — indicates spec/contract gap rather than simple tactical bug.`,
    );
  }
  if (openFindings.length >= 4) {
    lockReasons.push(`${openFindings.length} simultaneous blocking findings indicate scope/spec mismatch.`);
  }
  const combinedText = [reason, ...openFindings.map((f) => `${f.summary} ${f.repro ?? ""}`)].join(" ");
  const signalMatch = STRATEGIC_SIGNAL_RE.exec(combinedText);
  if (signalMatch) {
    lockReasons.push(`Strategic contract/runtime signal detected ("${signalMatch[0]}").`);
  }

  const scopeCheck = detectScopeCreepFindings(openFindings);
  if (scopeCheck.detected) {
    lockReasons.push(
      `Scope creep / uncovered depth detected (${scopeCheck.summary}) — pause for human Scope Decision (Keep Tight in OUT-*, Promote to REQ-*, or Defer).`,
    );
  }

  return { forcedStrategic: lockReasons.length > 0, lockReasons };
}

export const MAX_AUTO_SPLIT_DEPTH = 2;

export function enforceStrategistSafety(
  raw: z.infer<typeof StrategistSchema>,
  budgetRemaining: number,
  deterministicLock?: DeterministicClassification,
  splitDepth = 0,
): StrategistProposal {
  const forcedStrategic = deterministicLock?.forcedStrategic ?? false;
  const splitCapBlocked = raw.recommendedAction === "split" && splitDepth >= MAX_AUTO_SPLIT_DEPTH;
  const effectiveClassification = forcedStrategic || splitCapBlocked ? "strategic" : raw.classification;
  const safeAutonomousAction =
    raw.recommendedAction === "retry_with_repro" || (raw.recommendedAction === "split" && !splitCapBlocked);
  const allowAutonomous =
    !forcedStrategic &&
    effectiveClassification === "tactical" &&
    raw.mode === "autonomous_safe" &&
    safeAutonomousAction &&
    budgetRemaining > 0;
  const rationale = splitCapBlocked
    ? `${raw.rationale} (Auto-split depth ${splitDepth}/${MAX_AUTO_SPLIT_DEPTH} already reached — operator approval required.)`
    : raw.rationale;
  return {
    classification: effectiveClassification,
    mode: allowAutonomous ? "autonomous_safe" : "creative_requires_approval",
    recommendedAction: raw.recommendedAction,
    rationale,
    reproOrHint: raw.reproOrHint,
    creativeSteps: raw.creativeSteps,
    narrative: raw.narrative,
  };
}

function readFeatureSpecSnippet(ticketId: string): string {
  const feature = ticketId.split("/")[0];
  if (!feature) return "(no feature spec found)";
  const specPath = path.join(".scratch", feature, "spec.md");
  if (!existsSync(specPath)) return "(no .scratch spec.md found)";
  try {
    return readFileSync(specPath, "utf8").slice(0, 3500);
  } catch {
    return "(could not read spec.md)";
  }
}

export function writeTopDownDecisionBrief(params: {
  readonly ticket: TrackerTicketSnapshot;
  readonly candidateSha: string | null;
  readonly reason: string;
  readonly proposal: StrategistProposal;
  readonly logsDir?: string;
}): string | null {
  const { ticket, candidateSha, reason, proposal, logsDir } = params;
  const safeId = ticket.id.replaceAll(/[^a-z0-9_-]/giu, "-");
  const nav = proposal.narrative;
  const optionBullets =
    nav && nav.options.length > 0
      ? nav.options.map(
        (o) =>
          `${o.label} — ${o.tradeOff} (Signal: \`npm --prefix .sandcastle run temporal:cli -- signal <sliceWorkflowId> --action ${o.signalAction}${candidateSha ? ` --sha ${candidateSha}` : ""}${o.hint ? ` --hint "${o.hint}"` : ""}\`)`,
      )
      : [
        `Accept saved branch: \`npm --prefix .sandcastle run temporal:cli -- signal <sliceWorkflowId> --action approve_as_is${candidateSha ? ` --sha ${candidateSha}` : ""}\``,
        `Split slice: \`npm --prefix .sandcastle run temporal:cli -- signal <sliceWorkflowId> --action split\``,
        `Steer with 1-line hint: \`npm --prefix .sandcastle run temporal:cli -- signal <sliceWorkflowId> --action retry_with_hint --hint "..."\``,
        `Run [P] Parallel Prototype (3 isolated variants + Judge): \`npm --prefix .sandcastle run prototype -- --ticket ${ticket.id} --brief "${ticket.title}"\``,
      ];

  try {
    return writePmHtmlReport(
      {
        kind: "factory",
        slug: `narrative-${safeId}`,
        title: `Decision Brief (${proposal.classification.toUpperCase()}): ${ticket.id} — ${ticket.title}`,
        status: "attention",
        statusLabel:
          proposal.classification === "strategic"
            ? "Strategic Decision Needed"
            : "Human Decision Needed",
        executiveSummary: proposal.rationale,
        metrics: [
          { label: "Classification", value: proposal.classification.toUpperCase(), note: "Tactical vs Strategic" },
          { label: "Saved Checkpoint", value: candidateSha ?? ticket.branch, note: ticket.branch },
          { label: "Recommended", value: proposal.recommendedAction, note: "Strategist recommendation" },
        ],
        sections: [
          {
            heading: "1. The Main Goal",
            paragraphs: [nav?.mainGoal ?? `Deliver feature slice ${ticket.id}: ${ticket.title}.`],
          },
          {
            heading: "2. Where We Are in the Journey",
            paragraphs: [nav?.journeyProgress ?? `Paused on slice ${ticket.id} (${ticket.branch}).`],
          },
          {
            heading: "3. What Happened (Plain English)",
            paragraphs: [nav?.plainEnglishProblem ?? reason],
            bullets: proposal.creativeSteps.length > 0 ? proposal.creativeSteps : undefined,
          },
          {
            heading: "4. Your Options & 1-Line Resume Commands",
            bullets: optionBullets,
          },
        ],
      },
      logsDir,
    );
  } catch {
    return null;
  }
}

export async function runStrategistTriageActivity(params: {
  readonly ticket: TrackerTicketSnapshot;
  readonly imageName: string;
  readonly candidateSha: string | null;
  readonly reason: string;
  readonly openFindings: readonly FindingRecord[];
  readonly budgetRemaining: number;
}): Promise<StrategistProposal> {
  const { ticket, imageName, candidateSha, reason, openFindings, budgetRemaining } = params;
  const findingsText =
    openFindings.length > 0
      ? openFindings
        .map((f) => `- [${f.id}] (seen ${f.seenCount}x) ${f.summary}${f.repro ? ` | repro: ${f.repro}` : ""}`)
        .join("\n")
      : "- (no structured findings recorded)";

  const detLock = classifyStopDeterministically({ reason, openFindings, budgetRemaining });
  const stopReasonWithLock = detLock.forcedStrategic
    ? `${reason}\n[DETERMINISTIC STRATEGIC LOCK — MUST PAUSE FOR HUMAN]: ${detLock.lockReasons.join(" | ")}`
    : reason;

  let proposal: StrategistProposal;
  try {
    const run = await sandcastle.run({
      sandbox: createDockerSandbox(imageName),
      name: `Strategist ${ticket.id}`,
      agent: createAgent("high"),
      promptFile: "./.sandcastle/strategist-prompt.md",
      promptArgs: {
        TICKET_ID: ticket.id,
        TICKET_TITLE: ticket.title,
        BRANCH: ticket.branch,
        CANDIDATE_SHA: candidateSha ?? "(none)",
        STOP_REASON: stopReasonWithLock,
        BUDGET_REMAINING: String(budgetRemaining),
        OPEN_FINDINGS: findingsText,
        FEATURE_SPEC: readFeatureSpecSnippet(ticket.id),
      },
      maxIterations: 1,
      output: Output.object({ tag: "strategy", schema: StrategistSchema, maxRetries: 1 }),
    });
    proposal = enforceStrategistSafety(run.output, budgetRemaining, detLock, ticket.splitDepth);
  } catch (err) {
    proposal = {
      classification: "strategic",
      mode: "creative_requires_approval",
      recommendedAction: "custom_proposal",
      rationale: `Strategist unavailable (${err instanceof Error ? err.message : String(err)}); pausing for human decision.`,
      creativeSteps: [
        `Inspect saved branch ${ticket.branch} (${candidateSha ?? "no commit"})`,
        "Send a humanDecision signal via `npm --prefix .sandcastle run temporal:cli -- signal`.",
      ],
    };
  }

  if (proposal.mode === "creative_requires_approval") {
    const briefPath = writeTopDownDecisionBrief({ ticket, candidateSha, reason, proposal });
    return { ...proposal, briefPath };
  }
  return proposal;
}
