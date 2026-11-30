/**
 * Temporal Worker for Sandcastle Factory.
 *
 * Prerequisites:
 *   temporal server start-dev --db-filename .sandcastle/temporal.db
 * Run:
 *   npm --prefix .sandcastle run temporal:worker
 */

import { fileURLToPath } from "node:url";
import { NativeConnection, Worker } from "@temporalio/worker";
import { normalizeRepoCwd } from "./resilience.js";
import { createSandcastleActivities } from "./temporal-activities.js";
import { TEMPORAL_TASK_QUEUE } from "./temporal-types.js";

async function main(): Promise<void> {
  normalizeRepoCwd();
  const address = process.env["TEMPORAL_ADDRESS"] ?? "localhost:7233";
  const namespace = process.env["TEMPORAL_NAMESPACE"] ?? "default";
  const connection = await NativeConnection.connect({ address });
  const workflowsPath = fileURLToPath(new URL("./temporal-workflows.ts", import.meta.url));
  const activities = createSandcastleActivities();

  const worker = await Worker.create({
    connection,
    namespace,
    taskQueue: TEMPORAL_TASK_QUEUE,
    workflowsPath,
    activities,
  });

  const shutdown = (): void => {
    console.log("\nShutting down Temporal Sandcastle worker gracefully...");
    worker.shutdown();
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  console.log(`Temporal Sandcastle worker listening on ${address} (queue: ${TEMPORAL_TASK_QUEUE})`);
  try {
    await worker.run();
  } finally {
    await connection.close();
  }
}

main().catch((err) => {
  console.error("Temporal worker failed:", err);
  process.exit(1);
});
