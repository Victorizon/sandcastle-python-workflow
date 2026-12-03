/**
 * Single Supervised Temporal Runner for Sandcastle (`npm --prefix .sandcastle run temporal:run` / `start`).
 *
 * Automatically:
 *   1. Runs upfront safety preflight checks (HOME, Codex/Claude auth, Docker daemon, clean git worktree, cycle check).
 *   2. Acquires the shared repo mutation lock (`REPO_MUTATION_LOCK`).
 *   3. Starts local `temporal server start-dev --db-filename .sandcastle/temporal.db` if port 7233 isn't up.
 *   4. Boots the in-process Worker, starts/reconnects `goalWorkflow`, prints the Work-Tree Web UI (`:8233`),
 *      and writes an end-of-run PM HTML summary report.
 */

import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client, Connection, WorkflowExecutionAlreadyStartedError } from "@temporalio/client";
import { NativeConnection, Worker } from "@temporalio/worker";
import { resolveAgentKind } from "./agent-factory.js";
import { RunTracer } from "./diagnostics.js";
import { runGoalCloseout } from "./goal-closeout.js";
import {
  computeCrossRunTrends,
  generateImprovementProposals,
  loadAllRunTraces,
  writeImprovementBacklog,
} from "./telemetry-trends.js";
import { writePmHtmlReport } from "./pm-report.js";
import { REPO_MUTATION_LOCK, acquireRunLock, assertCleanGitWorktree } from "./preflight.js";
import { normalizeRepoCwd, resolvePythonBin } from "./resilience.js";
import { createSandcastleActivities } from "./temporal-activities.js";
import { type GoalStateSnapshot, TEMPORAL_TASK_QUEUE } from "./temporal-types.js";
import { goalWorkflow } from "./temporal-workflows.js";

function readFlag(args: readonly string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  return idx >= 0 ? args[idx + 1] : undefined;
}

function runPreflightChecks(pythonBin: string, imageName: string): void {
  if (!process.env["HOME"]) {
    throw new Error(
      "HOME is unset. Run inside WSL2 (recommended) or set HOME=$env:USERPROFILE so Sandcastle SessionStore works.",
    );
  }
  const agentKind = resolveAgentKind();
  if (agentKind === "claude") {
    const claudeCreds = path.join(process.env["HOME"], ".claude", ".credentials.json");
    if (!existsSync(claudeCreds) && !process.env["CLAUDE_CODE_OAUTH_TOKEN"] && !existsSync(".sandcastle/.env")) {
      throw new Error(`Missing Claude credentials at ${claudeCreds} (or CLAUDE_CODE_OAUTH_TOKEN in .sandcastle/.env).`);
    }
  } else {
    const authPath = path.join(process.env["HOME"], ".codex", "auth.json");
    if (!existsSync(authPath)) {
      throw new Error(`Missing Codex auth file at ${authPath}. Run \`codex login\` in WSL2 first.`);
    }
  }
  try {
    execFileSync("docker", ["info"], { stdio: "ignore" });
  } catch {
    throw new Error("Docker daemon is not reachable. Start Docker Desktop with WSL2 integration.");
  }
  const cliBin = agentKind === "claude" ? "claude" : "codex";
  try {
    execFileSync("docker", ["run", "--rm", "--entrypoint", "", imageName, cliBin, "--version"], { stdio: "pipe" });
  } catch (err) {
    throw new Error(
      `Agent CLI preflight failed inside ${imageName} (\`${cliBin} --version\`): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  assertCleanGitWorktree();
  try {
    execFileSync(pythonBin, ["scripts/local_tracker.py", "check-cycles"], { stdio: "pipe" });
  } catch (err) {
    const e = err as { stderr?: Buffer | string };
    throw new Error(`Ticket dependency cycle detected:\n${String(e.stderr ?? "")}`);
  }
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
      console.log("Local Temporal server ready (Workflows UI: http://localhost:8233/namespaces/default/workflows).");
      return child;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  child.kill();
  throw new Error(`Timed out waiting for local Temporal server on ${address}.`);
}

function writeSummaryReport(finalState: GoalStateSnapshot): string {
  const status =
    finalState.outcome === "goal_complete"
      ? "success"
      : finalState.outcome === "awaiting_human" || finalState.outcome === "resumable_pause"
        ? "attention"
        : "blocked";
  return writePmHtmlReport({
    kind: "factory",
    slug: finalState.goalId,
    title: `Sandcastle Supervised Run: ${finalState.goalId}`,
    status,
    statusLabel: finalState.outcome,
    executiveSummary: finalState.summary,
    metrics: [
      { label: "Outcome", value: finalState.outcome },
      { label: "Waves Run", value: String(finalState.wave) },
      { label: "Resolved", value: `${finalState.resolvedIds.length} / ${finalState.totalTickets}` },
      { label: "Awaiting Human", value: String(finalState.awaitingHumanIds.length) },
    ],
    sections: [
      {
        heading: "Work Tree Snapshot",
        bullets: [
          `Resolved: ${finalState.resolvedIds.join(", ") || "(none)"}`,
          `Awaiting Human: ${finalState.awaitingHumanIds.join(", ") || "(none)"}`,
          `Blocked by Dependencies: ${finalState.blockedIds.join(", ") || "(none)"}`,
        ],
      },
    ],
  });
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

  const pythonBin = resolvePythonBin();
  const imageName =
    readFlag(args, "--image") ?? process.env["SANDCASTLE_IMAGE"] ?? "sandcastle:python-codex";
  runPreflightChecks(pythonBin, imageName);
  const releaseLock = acquireRunLock(REPO_MUTATION_LOCK, "temporal");

  const address = process.env["TEMPORAL_ADDRESS"] ?? "localhost:7233";
  const namespace = process.env["TEMPORAL_NAMESPACE"] ?? "default";
  const goalId = readFlag(args, "--goal") ?? `goal-${new Date().toISOString().slice(0, 10)}`;
  const maxConcurrency = Number(readFlag(args, "--concurrency") ?? "2") || 2;
  const maxWaves = Number(readFlag(args, "--max-waves") ?? "20") || 20;
  const goalStartSha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  // Create a single shared trace file for the entire goal so activities append instead of overwriting latest-trace.txt
  if (!process.env["SANDCASTLE_TRACE_FILE"]) {
    const goalTracer = new RunTracer(".sandcastle/logs", false);
    process.env["SANDCASTLE_TRACE_FILE"] = goalTracer.traceFile;
  }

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
    releaseLock();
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
        console.log(`Started Supervised Goal Workflow: ${handle.workflowId}`);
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

    const reportPath = writeSummaryReport(finalState);
    const trends = computeCrossRunTrends(loadAllRunTraces(".sandcastle/logs"));
    const proposals = generateImprovementProposals(trends);
    const backlogPath = writeImprovementBacklog(".sandcastle/logs", trends, proposals);
    console.log(`\nGoal [${finalState.goalId}] finished: ${finalState.outcome}`);
    console.log(`Summary: ${finalState.summary}`);
    console.log(`PM HTML Report: ${reportPath}`);
    if (proposals.length > 0) {
      console.log(`Improvement Backlog (${proposals.length} proposal(s)): ${backlogPath}`);
    }
    if (finalState.outcome === "goal_complete" && !args.includes("--skip-closeout")) {
      await runGoalCloseout({
        goalId: finalState.goalId,
        baseRef: goalStartSha,
        imageName,
        pythonBin,
        skipComments: args.includes("--skip-comments"),
      });
    } else if (finalState.outcome === "resumable_pause") {
      console.log(
        `Wave cap reached with eligible work remaining. Continue with:\n  npm --prefix .sandcastle run start -- --goal ${finalState.goalId} --max-waves ${maxWaves + 10}`,
      );
    } else if (finalState.outcome !== "goal_complete") {
      console.log(`Inspect state: npm --prefix .sandcastle run temporal:cli -- status ${finalState.goalId}`);
    }
  } finally {
    await clientConnection.close();
    await nativeConnection.close();
    if (serverProc && serverProc.exitCode === null) serverProc.kill();
    releaseLock();
  }
}

main().catch((err) => {
  console.error("Temporal runner failed:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
