/**
 * Operational Safety Preflight Guards (`.sandcastle/preflight.ts`).
 *
 * Pure deterministic guards that prevent data loss, concurrent run collisions,
 * and LLM Planner hallucinations before any Docker container starts:
 *   1. Clean git worktree guard (protects uncommitted edits from branch switches / rollbacks)
 *   2. PID-aware run lockfile (blocks concurrent runs, auto-recovers stale locks after crashes)
 *   3. Ground-truth Planner cross-check against `local_tracker.py` (blocks hallucinated IDs,
 *      blocked tickets, or tampered `splitDepth`)
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

export interface TrackerTicketSnapshot {
  readonly id: string;
  readonly status: string;
  readonly split_depth: number;
  readonly open_blockers: readonly string[];
}

export interface PlannedTicketCandidate {
  readonly id: string;
  readonly title: string;
  readonly branch: string;
  readonly splitDepth: number;
}

export interface TicketSizeAssessment {
  readonly oversized: boolean;
  readonly criteriaCount: number;
  readonly fileRefCount: number;
  readonly nonEmptyLines: number;
  readonly reasons: readonly string[];
}

/**
 * Deterministic, zero-token upfront ticket-sizing check run BEFORE booting a Builder container.
 * Catches obviously oversized tickets (too many acceptance criteria, too many target files, or
 * huge prose specs) so the Decomposer splits them in ~15s instead of burning a doomed Builder run.
 */
export function assessTicketSizeRisk(
  ticketMarkdown: string,
  limits: {
    readonly maxCriteria?: number;
    readonly maxFileRefs?: number;
    readonly maxLines?: number;
  } = {},
): TicketSizeAssessment {
  const maxCriteria = limits.maxCriteria ?? 5;
  const maxFileRefs = limits.maxFileRefs ?? 4;
  const maxLines = limits.maxLines ?? 120;

  // Strip any parent spec appended by `local_tracker.py view` so sibling-slice paths don't inflate ticket size.
  const ticketOnly = ticketMarkdown.split(/\r?\n(?:===\s*PARENT SPEC|---\s*\r?\n#\s*Feature Spec)/iu)[0] ?? ticketMarkdown;
  const lines = ticketOnly.split(/\r?\n/u);
  const nonEmptyLines = lines.filter((l) => l.trim().length > 0).length;

  let inCriteria = false;
  let criteriaCount = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^#{1,4}\s+acceptance criteria\b/iu.test(trimmed)) {
      inCriteria = true;
      continue;
    }
    if (inCriteria && /^#{1,4}\s+/u.test(trimmed)) {
      inCriteria = false;
      continue;
    }
    if (inCriteria && /^(?:[-*]|\d+\.)\s+\S/u.test(trimmed)) {
      criteriaCount += 1;
    }
  }

  const fileMatches = ticketOnly.match(
    /\b(?:[a-zA-Z0-9_.-]+\/)+[a-zA-Z0-9_.-]+\.(?:py|ts|tsx|js|ipynb|yml|yaml|json)\b/gu,
  );
  const ignoredHarness = new Set([
    "scripts/check.py",
    "scripts/local_tracker.py",
    "scripts/test_guard.py",
    "scripts/adversarial_scan.py",
  ]);
  const distinctFiles = new Set(
    (fileMatches ?? []).filter(
      (f) => !f.startsWith(".scratch/") && !f.startsWith("docs/") && !ignoredHarness.has(f),
    ),
  );
  const fileRefCount = distinctFiles.size;

  const reasons: string[] = [];
  if (criteriaCount > maxCriteria) {
    reasons.push(`${criteriaCount} acceptance criteria exceeds upfront limit of ${maxCriteria}`);
  }
  if (fileRefCount > maxFileRefs) {
    reasons.push(`${fileRefCount} target files referenced exceeds upfront limit of ${maxFileRefs}`);
  }
  if (nonEmptyLines > maxLines) {
    reasons.push(`${nonEmptyLines} non-empty ticket lines exceeds upfront limit of ${maxLines}`);
  }
  return { oversized: reasons.length > 0, criteriaCount, fileRefCount, nonEmptyLines, reasons };
}

export interface StrategicRiskAssessment {
  readonly strategic: boolean;
  readonly reasons: readonly string[];
}

const STRATEGIC_DECISION_PHRASES =
  /\b(TBD|to be decided|open question|decide whether|choose between|not sure whether|needs architectural decision)\b/iu;

/**
 * Deterministic upfront Tactical-vs-Strategic router check.
 * Flags tickets that hide unresolved design/architectural choices BEFORE booting Builder.
 */
export function assessStrategicRisk(ticketMarkdown: string): StrategicRiskAssessment {
  const reasons: string[] = [];
  const phraseMatch = STRATEGIC_DECISION_PHRASES.exec(ticketMarkdown);
  if (phraseMatch) {
    reasons.push(`Contains unresolved decision phrase ("${phraseMatch[0]}") — resolve strategically before coding`);
  }
  const touchesContracts = /\b(docs\/adr\/|GLOSSARY\.md|CODING_STANDARDS\.md)\b/u.test(ticketMarkdown);
  const citesSpecOrAdr = /\b(REQ-\d+|INV-\d+|ADR-\d+)\b/u.test(ticketMarkdown);
  if (touchesContracts && !citesSpecOrAdr) {
    reasons.push("Modifies architectural contract docs (ADR/GLOSSARY/CODING_STANDARDS) without citing an approved REQ/ADR ID");
  }
  return { strategic: reasons.length > 0, reasons };
}

export const REPO_MUTATION_LOCK = ".run.lock";

/**
 * Best-effort cleanup of dangling git worktree records left behind after a hard
 * crash (`SIGKILL` / power loss) so `sandcastle/*` branches never get stuck locked.
 */
export function pruneStaleGitWorktrees(cwd = process.cwd()): void {
  try {
    execFileSync("git", ["worktree", "prune"], {
      cwd,
      stdio: "ignore",
    });
  } catch {
    // Non-fatal: e.g., non-git temp dir or older git without worktree support
  }
}

export function assertCleanGitWorktree(cwd = process.cwd()): void {
  pruneStaleGitWorktrees(cwd);
  const status = execFileSync("git", ["status", "--porcelain"], {
    cwd,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  }).trim();
  if (status.length > 0) {
    const preview = status.split(/\r?\n/u).slice(0, 5).join("\n  ");
    throw new Error(
      `Refusing to start Sandcastle with uncommitted local edits (protects your work from branch resets):\n  ${preview}\n` +
        `Commit or stash your changes first (\`git stash\` or \`git commit\`).`,
    );
  }
}

/**
 * Commits ONLY `.scratch/` ticket/tracker state if dirty so escalations or
 * auto-splits never leave uncommitted `.scratch/` edits that deadlock the next cycle.
 */
export function commitScratchState(message: string, cwd = process.cwd()): boolean {
  const dirty = execFileSync("git", ["status", "--porcelain", "--", ".scratch/"], {
    cwd,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  }).trim();
  if (dirty.length === 0) {
    return false;
  }
  execFileSync("git", ["add", "--", ".scratch/"], { cwd, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", message, "--", ".scratch/"], { cwd, stdio: "ignore" });
  return true;
}

/**
 * Atomically rolls back HEAD to `targetSha` AND removes untracked files left behind
 * by a failed merge (preserving `.sandcastle/logs` and `.venv`) so the next run
 * starts from a guaranteed-clean working tree.
 */
export function rollbackToCommitClean(targetSha: string, cwd = process.cwd()): void {
  execFileSync("git", ["reset", "--hard", targetSha], { cwd, stdio: "inherit" });
  execFileSync("git", ["clean", "-fd", "-e", ".sandcastle/logs", "-e", ".venv"], {
    cwd,
    stdio: "inherit",
  });
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // EPERM means process exists but belongs to another user
    return code === "EPERM";
  }
}

/**
 * Acquires an exclusive lockfile under `.sandcastle/logs/<lockName>`.
 * Automatically cleans up stale locks left behind by a crashed/killed process.
 */
export function acquireRunLock(
  lockName = ".run.lock",
  label = "factory",
  logsDir = path.join(".sandcastle", "logs"),
): () => void {
  mkdirSync(logsDir, { recursive: true });
  const lockPath = path.join(logsDir, lockName);

  const payload =
    JSON.stringify({ pid: process.pid, label, startedAt: new Date().toISOString() }, null, 2) + "\n";

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(lockPath, payload, { encoding: "utf8", flag: "wx" });
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
        throw err;
      }
      try {
        const existing = JSON.parse(readFileSync(lockPath, "utf8")) as {
          pid?: number;
          label?: string;
          startedAt?: string;
        };
        if (typeof existing.pid === "number" && isPidAlive(existing.pid)) {
          throw new Error(
            `Another Sandcastle ${existing.label ?? "run"} is already active (PID ${existing.pid}, started ${existing.startedAt ?? "unknown"}). ` +
              `Wait for it to finish or stop it before starting a second run.`,
          );
        }
      } catch (readErr) {
        if (readErr instanceof Error && readErr.message.startsWith("Another Sandcastle")) {
          throw readErr;
        }
        // Malformed/stale lockfile — safe to remove and retry atomically
      }
      try {
        unlinkSync(lockPath);
      } catch {
        // Another process may have already removed the stale lock
      }
      if (attempt === 1) {
        throw new Error(`Could not acquire Sandcastle lockfile ${lockPath} due to concurrent startup.`);
      }
    }
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    try {
      if (existsSync(lockPath)) unlinkSync(lockPath);
    } catch {
      // ignore cleanup errors on shutdown
    }
  };
}

/**
 * Deterministically validates LLM Planner output against live `local_tracker.py` ground truth:
 *   - Drops unknown IDs, non-`ready-for-agent` tickets, duplicates, or tickets with open blockers
 *   - Overwrites `splitDepth` with the tracker's authoritative `split_depth` (prevents infinite splitting)
 */
export function validatePlannedTicketsAgainstTracker<T extends PlannedTicketCandidate>(
  planned: readonly T[],
  trackerReadyTickets: readonly TrackerTicketSnapshot[],
): { readonly valid: T[]; readonly droppedReasons: readonly string[] } {
  const byId = new Map(trackerReadyTickets.map((t) => [t.id, t]));
  const seen = new Set<string>();
  const valid: T[] = [];
  const droppedReasons: string[] = [];

  for (const item of planned) {
    if (seen.has(item.id)) {
      droppedReasons.push(`${item.id}: duplicate entry in Planner batch.`);
      continue;
    }
    seen.add(item.id);
    const truth = byId.get(item.id);
    if (!truth) {
      droppedReasons.push(`${item.id}: not found in live ready-for-agent tracker queue.`);
      continue;
    }
    if (truth.status !== "ready-for-agent") {
      droppedReasons.push(`${item.id}: status is "${truth.status}" (expected ready-for-agent).`);
      continue;
    }
    if (truth.open_blockers.length > 0) {
      droppedReasons.push(
        `${item.id}: still blocked by [${truth.open_blockers.join(", ")}] — dropped.`,
      );
      continue;
    }
    valid.push({
      ...item,
      splitDepth: truth.split_depth,
    });
  }

  return { valid, droppedReasons };
}

export interface DockerCliPreflightOps {
  readonly inspectImageId: (imageName: string) => string;
  readonly verifyCliVersion: (imageName: string, cliBin: string) => string;
}

interface PreflightCliCacheEntry {
  readonly imageId: string;
  readonly cliBin: string;
  readonly versionOutput: string;
  readonly verifiedAt: string;
}

const DEFAULT_DOCKER_CLI_OPS: DockerCliPreflightOps = {
  inspectImageId: (imageName) =>
    execFileSync("docker", ["image", "inspect", "--format", "{{.Id}}", imageName], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim(),
  verifyCliVersion: (imageName, cliBin) =>
    execFileSync("docker", ["run", "--rm", "--entrypoint", "", imageName, cliBin, "--version"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim(),
};

/**
 * Verifies that `cliBin` is runnable inside `imageName`, caching the result in
 * `.sandcastle/.cache/preflight-cli.json` keyed by `${imageName}::${cliBin}` and the
 * immutable Docker image digest (`{{.Id}}`). Image rebuilds or agent switches invalidate automatically.
 */
export function verifyAgentCliInDockerImage(
  imageName: string,
  cliBin: string,
  opts?: {
    readonly cachePath?: string;
    readonly useCache?: boolean;
    readonly ops?: DockerCliPreflightOps;
  },
): { readonly cached: boolean; readonly imageId: string; readonly versionOutput: string } {
  const ops = opts?.ops ?? DEFAULT_DOCKER_CLI_OPS;
  const cachePath = opts?.cachePath ?? path.join(".sandcastle", ".cache", "preflight-cli.json");
  const useCache = opts?.useCache ?? process.env["SANDCASTLE_PREFLIGHT_CACHE"] !== "0";

  let imageId = "";
  try {
    imageId = ops.inspectImageId(imageName).trim();
  } catch (err) {
    throw new Error(
      `Docker image \`${imageName}\` not found or unreadable (build it with \`docker build -f .sandcastle/Dockerfile -t ${imageName} .\`): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!imageId) {
    throw new Error(`Docker image \`${imageName}\` returned an empty image ID.`);
  }

  const cacheKey = `${imageName}::${cliBin}`;
  let cache: Record<string, PreflightCliCacheEntry> = {};
  if (useCache && existsSync(cachePath)) {
    try {
      const parsed = JSON.parse(readFileSync(cachePath, "utf8")) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        cache = parsed as Record<string, PreflightCliCacheEntry>;
      }
    } catch {
      // Corrupt cache JSON — ignore and overwrite after fresh verification
    }
  }

  const hit = useCache ? cache[cacheKey] : undefined;
  if (
    hit &&
    hit.imageId === imageId &&
    hit.cliBin === cliBin &&
    typeof hit.versionOutput === "string" &&
    hit.versionOutput.trim().length > 0
  ) {
    return { cached: true, imageId, versionOutput: hit.versionOutput };
  }

  let versionOutput = "";
  try {
    versionOutput = ops.verifyCliVersion(imageName, cliBin).trim();
  } catch (err) {
    throw new Error(
      `Agent CLI preflight failed inside ${imageName} (\`${cliBin} --version\`): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!versionOutput) {
    versionOutput = `${cliBin} ok`;
  }

  if (useCache) {
    try {
      mkdirSync(path.dirname(cachePath), { recursive: true });
      cache[cacheKey] = {
        imageId,
        cliBin,
        versionOutput,
        verifiedAt: new Date().toISOString(),
      };
      writeFileSync(cachePath, `${JSON.stringify(cache, null, 2)}\n`, "utf8");
    } catch {
      // Non-fatal if cache directory is read-only
    }
  }

  return { cached: false, imageId, versionOutput };
}
