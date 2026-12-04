/**
 * Shared Agent & Docker Sandbox Factory (`.sandcastle/agent-factory.ts`).
 *
 * Defaults to `codex` (for work environments with `~/.codex/auth.json`).
 * Switch to Claude Code on personal machines with `SANDCASTLE_AGENT=claude`
 * (uses `CLAUDE_CODE_OAUTH_TOKEN` in `.sandcastle/.env` or mounts `~/.claude/.credentials.json`).
 */

import { existsSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import * as sandcastle from "@ai-hero/sandcastle";
import { docker } from "@ai-hero/sandcastle/sandboxes/docker";

export type AgentKind = "codex" | "claude";

export function resolveAgentKind(cliArg?: string): AgentKind {
  const raw = (cliArg ?? process.env["SANDCASTLE_AGENT"] ?? "codex").trim().toLowerCase();
  return raw === "claude" || raw === "claude-code" ? "claude" : "codex";
}

export function createAgent(
  effort: "low" | "medium" | "high" = "medium",
  kind: AgentKind = resolveAgentKind(),
  opts?: { readonly captureSessions?: boolean },
) {
  // Default false: avoids redundant `docker cp` session exports & WSL2 SessionCaptureError
  // on non-forking agents; Prototype Explorer explicitly opts in when forking.
  const captureSessions = opts?.captureSessions ?? process.env["SANDCASTLE_CAPTURE_SESSIONS"] === "1";
  if (kind === "claude") {
    const claudeModel = process.env["CLAUDE_MODEL"] ?? "sonnet";
    return sandcastle.claudeCode(claudeModel, {
      effort,
      permissionMode: "bypassPermissions",
      captureSessions,
    });
  }
  const codexModel = process.env["CODEX_MODEL"] ?? "gpt-5.4";
  return sandcastle.codex(codexModel, {
    effort,
    approvalsReviewer: "auto_review",
    captureSessions,
  });
}

export function createDockerSandbox(
  imageName = process.env["SANDCASTLE_IMAGE"] ?? "sandcastle:python-codex",
  kind: AgentKind = resolveAgentKind(),
) {
  const home = process.env["HOME"] ?? os.homedir();
  const mounts: { hostPath: string; sandboxPath: string; readonly: boolean }[] = [];

  if (kind === "claude") {
    const credsPath = path.join(home, ".claude", ".credentials.json");
    if (existsSync(credsPath)) {
      mounts.push({
        hostPath: credsPath,
        sandboxPath: "/home/agent/.claude/.credentials.json",
        readonly: true,
      });
    }
  } else {
    const authPath = path.join(home, ".codex", "auth.json");
    if (existsSync(authPath)) {
      mounts.push({
        hostPath: authPath,
        sandboxPath: "/home/agent/.codex/auth.json",
        readonly: true,
      });
    }
  }

  // Mount sanitized log memory OUTSIDE /home/agent/workspace so Docker never creates
  // root-owned mountpoint directories inside host git worktrees on Linux/WSL2.
  const repoRoot =
    path.basename(process.cwd()) === ".sandcastle"
      ? path.resolve(process.cwd(), "..")
      : process.cwd();
  const memoryDir = path.join(repoRoot, ".sandcastle", "logs", "memory");
  if (existsSync(memoryDir)) {
    mounts.push({
      hostPath: memoryDir,
      sandboxPath: "/tmp/sandcastle-memory",
      readonly: true,
    });
  }

  // Persistent host cache for Ruff + Hypothesis across containers (never shared for SQLite testmon)
  const cacheDir = path.join(repoRoot, ".sandcastle", ".cache");
  try {
    mkdirSync(path.join(cacheDir, "ruff"), { recursive: true });
    mkdirSync(path.join(cacheDir, "hypothesis"), { recursive: true });
    mounts.push({
      hostPath: cacheDir,
      sandboxPath: "/tmp/sandcastle-cache",
      readonly: false,
    });
  } catch {
    // Non-fatal if host cache directory cannot be created
  }

  return docker({
    imageName,
    mounts,
  });
}
