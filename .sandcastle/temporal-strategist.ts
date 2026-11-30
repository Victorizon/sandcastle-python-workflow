/**
 * Intermediate Recovery Strategist activity for Temporal Sandcastle workflows.
 *
 * Wakes up ONLY when deterministic routing hits a real blocker. Enforces a hard
 * authority boundary:
 *   - `autonomous_safe` -> ONLY `retry_with_repro` or `split` within remaining budget.
 *   - `creative_requires_approval` -> pauses for explicit human approval via Temporal Signal.
 */

import * as sandcastle from "@ai-hero/sandcastle";
import { Output } from "@ai-hero/sandcastle";
import { z } from "zod";
import { createAgent, createDockerSandbox } from "./agent-factory.js";
import type {
  FindingRecord,
  StrategistProposal,
  TrackerTicketSnapshot,
} from "./temporal-types.js";

const StrategistSchema = z.object({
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
});

export function enforceStrategistSafety(
  raw: z.infer<typeof StrategistSchema>,
  budgetRemaining: number,
): StrategistProposal {
  const safeAutonomousAction =
    raw.recommendedAction === "retry_with_repro" || raw.recommendedAction === "split";
  const allowAutonomous =
    raw.mode === "autonomous_safe" && safeAutonomousAction && budgetRemaining > 0;
  return {
    mode: allowAutonomous ? "autonomous_safe" : "creative_requires_approval",
    recommendedAction: raw.recommendedAction,
    rationale: raw.rationale,
    reproOrHint: raw.reproOrHint,
    creativeSteps: raw.creativeSteps,
  };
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
        STOP_REASON: reason,
        BUDGET_REMAINING: String(budgetRemaining),
        OPEN_FINDINGS: findingsText,
      },
      maxIterations: 1,
      output: Output.object({ tag: "strategy", schema: StrategistSchema, maxRetries: 1 }),
    });
    return enforceStrategistSafety(run.output, budgetRemaining);
  } catch (err) {
    return {
      mode: "creative_requires_approval",
      recommendedAction: "custom_proposal",
      rationale: `Strategist unavailable (${err instanceof Error ? err.message : String(err)}); pausing for human decision.`,
      creativeSteps: [
        `Inspect saved branch ${ticket.branch} (${candidateSha ?? "no commit"})`,
        "Send a humanDecision signal via `npm --prefix .sandcastle run temporal:cli -- signal`.",
      ],
    };
  }
}
