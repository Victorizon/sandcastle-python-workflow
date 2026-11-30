/**
 * One-command Temporal launcher for Sandcastle Factory (`npm --prefix .sandcastle run temporal:run`).
 *
 * Automatically:
 *   1. Checks if a local Temporal server is reachable on `localhost:7233`; if not, spawns
 *      `temporal server start-dev --db-filename .sandcastle/temporal.db` in the background.
 *   2. Starts the Sandcastle Temporal Worker in-process.
 *   3. Starts (or reconnects to) `goalWorkflow` and prints the Temporal Web UI link (`:8233`).
 *   4. Shuts down gracefully on completion or SIGINT/SIGTERM.
 */

import { type ChildProcess, spawn } from "node:child_process";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { Client, Connection, WorkflowExecutionAlreadyStartedError } from "@temporalio/client";
import { NativeConnection, Worker } from "@temporalio/worker";
import { normalizeRepoCwd } from "./resilience.js";
import { createSandcastleActivities } from "./temporal-activities.js";
import { TEMPORAL_TASK_QUEUE } from "./temporal-types.js";
import { goalWorkflow } from "./temporal-workflows.js";

function readFlag(args: readonly string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  return idx >= 0 ? args[idx + 1] : undefined;
}

function isPortOpen(host: string, port: number, timeoutMs = 600): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    const done = (ok: boolean): void => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

async function ensureLocalTemporalServer(address: string): Promise<ChildProcess | null> {
  const [host = "127.0.0.1", rawPort = "7233"] = address.split(":");
  const port = Number(rawPort) || 7233;
  if (await isPortOpen(host, port)) return null;

  console.log("Local Temporal server not running — starting `temporal server start-dev`...");
  const temporalBin = process.env["TEMPORAL_BIN"] ?? "temporal";
  const child = spawn(
    temporalBin,
    ["server", "start-dev", "--db-filename", ".sandcastle/temporal.db"],
    { stdio: "ignore" },
  );
  child.once("error", (err) => {
    console.error(
      `Failed to launch \`temporal\` CLI (${err.message}). Install it once with:\n` +
        "  curl -sSf https://temporal.download/cli.sh | sh",
    );
  });

  for (let i = 0; i < 30; i++) {
    if (child.exitCode !== null) {
      throw new Error(
        `temporal server exited early (code ${child.exitCode}). Ensure \`temporal\` CLI is installed: curl -sSf https://temporal.download/cli.sh | sh`,
      );
    }
    if (await isPortOpen(host, port)) {
      console.log("Local Temporal server ready (Web UI: http://localhost:8233).");
      return child;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  child.kill();
  throw new Error(`Timed out waiting for local Temporal server on ${address}.`);
}

async function main(): Promise<void> {
  normalizeRepoCwd();
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(
      "Usage: npm --prefix .sandcastle run temporal:run -- [--goal <id>] [--concurrency <n>] [--max-waves <n>] [--image <name>]",
    );
    return;
  }

  const address = process.env["TEMPORAL_ADDRESS"] ?? "localhost:7233";
  const namespace = process.env["TEMPORAL_NAMESPACE"] ?? "default";
  const goalId = readFlag(args, "--goal") ?? `goal-${new Date().toISOString().slice(0, 10)}`;
  const maxConcurrency = Number(readFlag(args, "--concurrency") ?? "2") || 2;
  const maxWaves = Number(readFlag(args, "--max-waves") ?? "20") || 20;
  const imageName =
    readFlag(args, "--image") ?? process.env["SANDCASTLE_IMAGE"] ?? "sandcastle:python-codex";

  const serverProc = await ensureLocalTemporalServer(address);
  const nativeConnection = await NativeConnection.connect({ address });
  const clientConnection = await Connection.connect({ address });
  const client = new Client({ connection: clientConnection, namespace });
  const workflowsPath = fileURLToPath(new URL("./temporal-workflows.ts", import.meta.url));
  const worker = await Worker.create({
    connection: nativeConnection,
    namespace,
    taskQueue: TEMPORAL_TASK_QUEUE,
    workflowsPath,
    activities: createSandcastleActivities(),
  });

  const cleanup = (): void => {
    worker.shutdown();
    if (serverProc && serverProc.exitCode === null) serverProc.kill();
  };
  process.once("SIGINT", cleanup);
  process.once("SIGTERM", cleanup);

  try {
    const finalState = await worker.runUntil(async () => {
      let handle;
      try {
        handle = await client.workflow.start(goalWorkflow, {
          taskQueue: TEMPORAL_TASK_QUEUE,
          workflowId: goalId,
          args: [{ goalId, imageName, maxConcurrency, maxWaves }],
        });
        console.log(`Started Goal Workflow: ${handle.workflowId}`);
      } catch (err) {
        if (err instanceof WorkflowExecutionAlreadyStartedError) {
          handle = client.workflow.getHandle(goalId);
          console.log(`Reconnected to running Goal Workflow: ${goalId}`);
        } else {
          throw err;
        }
      }
      console.log(`Temporal Work-Tree UI: http://localhost:8233/namespaces/${namespace}/workflows/${goalId}`);
      return handle.result();
    });

    console.log(`\nGoal [${finalState.goalId}] finished with outcome: ${finalState.outcome}`);
    console.log(`Summary: ${finalState.summary}`);
    if (finalState.outcome !== "goal_complete") {
      console.log(
        `Inspect state: npm --prefix .sandcastle run temporal:cli -- status ${finalState.goalId}`,
      );
    }
  } finally {
    await clientConnection.close();
    await nativeConnection.close();
    if (serverProc && serverProc.exitCode === null) serverProc.kill();
  }
}

main().catch((err) => {
  console.error("Temporal launcher failed:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
