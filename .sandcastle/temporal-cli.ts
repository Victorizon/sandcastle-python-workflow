/**
 * CLI for starting, querying, pausing, resuming, and signaling Temporal Sandcastle workflows.
 *
 * Examples:
 *   npm --prefix .sandcastle run temporal:cli -- start --goal auth-refactor --concurrency 2
 *   npm --prefix .sandcastle run temporal:cli -- status auth-refactor
 *   npm --prefix .sandcastle run temporal:cli -- signal auth-refactor-w1-slice-1 --action approve_diff_exception --sha abc1234
 */

import { Client, Connection } from "@temporalio/client";
import { normalizeRepoCwd } from "./resilience.js";
import {
  type HumanDecision,
  type HumanDecisionAction,
  TEMPORAL_TASK_QUEUE,
} from "./temporal-types.js";
import {
  getGoalStateQuery,
  getSliceStateQuery,
  goalWorkflow,
  humanDecisionSignal,
  pauseGoalSignal,
  resumeGoalSignal,
} from "./temporal-workflows.js";

function readFlag(args: readonly string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  return idx >= 0 ? args[idx + 1] : undefined;
}

async function main(): Promise<void> {
  normalizeRepoCwd();
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === "--help" || command === "-h") {
    console.log(
      [
        "Usage:",
        "  temporal-cli start [--goal <id>] [--concurrency <n>] [--max-waves <n>] [--image <name>]",
        "  temporal-cli status <workflowId> [--slice]",
        "  temporal-cli signal <sliceWorkflowId> --action approve_as_is|approve_diff_exception|retry_with_hint|split|skip|abort [--hint <text>] [--sha <sha>]",
        "  temporal-cli pause <goalWorkflowId>",
        "  temporal-cli resume <goalWorkflowId>",
      ].join("\n"),
    );
    return;
  }

  const address = process.env["TEMPORAL_ADDRESS"] ?? "localhost:7233";
  const namespace = process.env["TEMPORAL_NAMESPACE"] ?? "default";
  const connection = await Connection.connect({ address });
  const client = new Client({ connection, namespace });

  try {
    if (command === "start") {
      const goalId = readFlag(rest, "--goal") ?? `goal-${Date.now()}`;
      const maxConcurrency = Number(readFlag(rest, "--concurrency") ?? "2") || 2;
      const maxWaves = Number(readFlag(rest, "--max-waves") ?? "20") || 20;
      const imageName =
        readFlag(rest, "--image") ?? process.env["SANDCASTLE_DOCKER_IMAGE"] ?? "sandcastle-python:latest";

      const handle = await client.workflow.start(goalWorkflow, {
        taskQueue: TEMPORAL_TASK_QUEUE,
        workflowId: goalId,
        args: [{ goalId, imageName, maxConcurrency, maxWaves }],
      });
      console.log(`Started Goal Workflow: ${handle.workflowId}`);
      console.log(`Temporal Web UI: http://localhost:8233/namespaces/${namespace}/workflows/${handle.workflowId}`);
      return;
    }

    const workflowId = rest[0];
    if (!workflowId) {
      throw new Error(`Missing <workflowId> for command '${command}'.`);
    }
    const handle = client.workflow.getHandle(workflowId);

    if (command === "status") {
      const isSlice = rest.includes("--slice");
      const snapshot = isSlice
        ? await handle.query(getSliceStateQuery)
        : await handle.query(getGoalStateQuery);
      console.log(JSON.stringify(snapshot, null, 2));
      return;
    }

    if (command === "pause") {
      await handle.signal(pauseGoalSignal);
      console.log(`Sent pause signal to ${workflowId}.`);
      return;
    }

    if (command === "resume") {
      await handle.signal(resumeGoalSignal);
      console.log(`Sent resume signal to ${workflowId}.`);
      return;
    }

    if (command === "signal") {
      const action = readFlag(rest, "--action") as HumanDecisionAction | undefined;
      if (!action) throw new Error("Missing --action flag for 'signal'.");
      const decision: HumanDecision = {
        action,
        hint: readFlag(rest, "--hint"),
        approvedSha: readFlag(rest, "--sha"),
      };
      await handle.signal(humanDecisionSignal, decision);
      console.log(`Sent humanDecision (${action}) to ${workflowId}.`);
      return;
    }

    throw new Error(`Unknown command '${command}'. Run with --help.`);
  } finally {
    await connection.close();
  }
}

main().catch((err) => {
  console.error("Temporal CLI error:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
