/**
 * Always-On 3-Layer Scope Creep Guard (`.sandcastle/scope-guard.ts`).
 *
 * Keeps agents anchored to the original spec (`docs/specs/<slug>.md`) without blocking real bugs:
 *   - Layer 1: Parses `REQ-*`, `INV-*`, and `OUT-*` from the feature spec and checks Reviewer findings
 *              for `unspec_edge_case` depth that wasn't asked for in the original spec.
 *   - Layer 2: Deterministic diff-vs-ticket check (zero LLM cost) flagging unrequested production files
 *              and diff-budget overages BEFORE Reviewer runs.
 *   - Layer 3: Validates Splitter sub-tickets for `scope_expansion: true` and logs uncovered depth
 *              opportunities to `.scratch/<feature>/scope-discoveries.md` for optional mid-project `$grill-me`.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";

export type ScopeBasis = "req_cited" | "invariant_cited" | "unspec_edge_case";

export interface SpecEntry {
  readonly id: string;
  readonly text: string;
}

export interface SpecContract {
  readonly specPath: string;
  readonly requirements: readonly SpecEntry[];
  readonly invariants: readonly SpecEntry[];
  readonly outOfScope: readonly SpecEntry[];
}

export interface DiffScopeAudit {
  readonly hasScopeWarnings: boolean;
  readonly unrequestedFiles: readonly string[];
  readonly overBudget: boolean;
  readonly summary: string;
}

export interface ScopeCreepCheck {
  readonly detected: boolean;
  readonly uncoveredSummaries: readonly string[];
  readonly summary: string;
}

const SPEC_LINE_RE = /^[-*]?\s*\*{0,2}((?:REQ|INV|OUT)-[A-Za-z0-9_-]+)\*{0,2}\s*[:—-]\s*\*{0,2}\s*(.+)$/u;

export function parseSpecContract(specMarkdown: string, specPath = "docs/specs/spec.md"): SpecContract {
  const requirements: SpecEntry[] = [];
  const invariants: SpecEntry[] = [];
  const outOfScope: SpecEntry[] = [];

  for (const rawLine of specMarkdown.split(/\r?\n/u)) {
    const match = SPEC_LINE_RE.exec(rawLine.trim());
    if (!match?.[1] || !match[2]) continue;
    const entry: SpecEntry = { id: match[1].toUpperCase(), text: match[2].trim() };
    if (entry.id.startsWith("REQ-")) requirements.push(entry);
    else if (entry.id.startsWith("INV-")) invariants.push(entry);
    else if (entry.id.startsWith("OUT-")) outOfScope.push(entry);
  }
  return { specPath, requirements, invariants, outOfScope };
}

export function loadSpecForTicket(ticketId: string, repoRoot = process.cwd()): SpecContract | null {
  const featureSlug = ticketId.includes("/") ? ticketId.split("/")[0]! : ticketId;
  // Prefer active `.scratch/<feature>/spec.md`, then fall back to `docs/specs/<feature>.md`.
  const scratchSpec = path.join(repoRoot, ".scratch", featureSlug, "spec.md");
  if (existsSync(scratchSpec)) {
    return parseSpecContract(
      readFileSync(scratchSpec, "utf8"),
      path.relative(repoRoot, scratchSpec).replaceAll("\\", "/"),
    );
  }
  const specsDir = path.join(repoRoot, "docs", "specs");
  if (!existsSync(specsDir)) return null;

  const exact = path.join(specsDir, `${featureSlug}.md`);
  if (existsSync(exact)) {
    return parseSpecContract(readFileSync(exact, "utf8"), path.relative(repoRoot, exact).replaceAll("\\", "/"));
  }
  const files = readdirSync(specsDir).filter((f) => f.endsWith(".md") && f !== "TEMPLATE.md");
  const fuzzy = files.find((f) => f.toLowerCase().includes(featureSlug.toLowerCase()));
  if (!fuzzy) return null;
  const fullPath = path.join(specsDir, fuzzy);
  return parseSpecContract(readFileSync(fullPath, "utf8"), path.relative(repoRoot, fullPath).replaceAll("\\", "/"));
}

export function formatSpecContractForPrompt(contract: SpecContract | null): string {
  if (!contract) {
    return "(No feature spec found under .scratch/<feature>/spec.md or docs/specs/ — use ticket acceptance criteria as scope boundary.)";
  }
  const lines = [`Spec: ${contract.specPath}`];
  if (contract.requirements.length > 0) {
    lines.push("In-Scope Requirements:");
    for (const r of contract.requirements.slice(0, 15)) lines.push(`- ${r.id}: ${r.text}`);
  }
  if (contract.invariants.length > 0) {
    lines.push("Safety Invariants:");
    for (const inv of contract.invariants.slice(0, 10)) lines.push(`- ${inv.id}: ${inv.text}`);
  }
  if (contract.outOfScope.length > 0) {
    lines.push("Explicitly Out of Scope (DO NOT BUILD):");
    for (const o of contract.outOfScope.slice(0, 10)) lines.push(`- ${o.id}: ${o.text}`);
  }
  return lines.join("\n");
}

const IGNORED_HARNESS_PATHS = new Set([
  "scripts/check.py",
  "scripts/local_tracker.py",
  "scripts/test_guard.py",
  "scripts/adversarial_scan.py",
]);

function extractDeclaredTargetFiles(ticketMarkdown: string): Set<string> {
  const matches = ticketMarkdown.match(
    /\b(?:[a-zA-Z0-9_.-]+\/)+[a-zA-Z0-9_.-]+\.(?:py|ts|tsx|js|ipynb|yml|yaml|json)\b/gu,
  );
  const files = (matches ?? [])
    .map((f) => f.replaceAll("\\", "/"))
    .filter((f) => !IGNORED_HARNESS_PATHS.has(f));
  return new Set(files);
}

function normalizeNumstatPath(rawPath: string): string {
  // Handle git numstat rename syntax: `src/{old.py => new.py}` or `old.py => new.py`
  const braceRename = /^(.*)\{[^{}]*=>\s*([^{}]*)\}(.*)$/u.exec(rawPath);
  if (braceRename) {
    return `${braceRename[1]}${braceRename[2]}${braceRename[3]}`.replaceAll("//", "/").trim();
  }
  const plainRename = /^.+=>\s*(.+)$/u.exec(rawPath);
  return (plainRename ? plainRename[1]! : rawPath).trim();
}

/**
 * Layer 2 (Deterministic, zero LLM cost): flags production files touched outside the ticket's
 * declared targets and diff-line budget overages so Reviewer polices over-building too.
 */
export function assessDiffScopeDrift(params: {
  readonly ticketMarkdown: string;
  readonly changedFiles: readonly string[];
  readonly measuredRawLines: number;
  readonly lineBudget: number;
}): DiffScopeAudit {
  const declared = extractDeclaredTargetFiles(params.ticketMarkdown);
  const unrequestedFiles: string[] = [];

  if (declared.size > 0) {
    for (const rawFile of params.changedFiles) {
      const f = rawFile.replaceAll("\\", "/");
      const isTestOrMeta =
        f.startsWith("tests/") ||
        f.startsWith("tests_tooling/") ||
        f.startsWith(".scratch/") ||
        f.startsWith("docs/");
      if (isTestOrMeta) continue;
      if (!declared.has(f)) unrequestedFiles.push(f);
    }
  }

  const overBudget = params.measuredRawLines > params.lineBudget;
  const parts: string[] = [];
  if (unrequestedFiles.length > 0) {
    parts.push(`Unrequested production file(s) modified outside ticket targets: ${unrequestedFiles.join(", ")}`);
  }
  if (overBudget) {
    parts.push(`Changed lines (${params.measuredRawLines}) exceed ticket budget (${params.lineBudget})`);
  }
  return {
    hasScopeWarnings: parts.length > 0,
    unrequestedFiles,
    overBudget,
    summary:
      parts.length > 0
        ? `SCOPE AUDIT WARNINGS:\n${parts.map((p) => `- ${p}`).join("\n")}`
        : "Scope audit clean: changed files and diff size match ticket boundaries.",
  };
}

/**
 * Layer 1: detects Reviewer findings representing newly uncovered depth (`unspec_edge_case`)
 * so Strategist pauses for a human Scope Decision instead of blindly burning Fixer rounds.
 */
export function detectScopeCreepFindings(
  findings: readonly { readonly summary: string; readonly scopeBasis?: ScopeBasis; readonly reqId?: string }[],
): ScopeCreepCheck {
  const uncovered = findings.filter((f) => f.scopeBasis === "unspec_edge_case");
  if (uncovered.length === 0) {
    return { detected: false, uncoveredSummaries: [], summary: "" };
  }
  const uncoveredSummaries = uncovered.map((f) => f.summary);
  return {
    detected: true,
    uncoveredSummaries,
    summary: `Uncovered depth outside original spec (${uncovered.length} item(s)): ${uncoveredSummaries.join("; ")}`,
  };
}

/**
 * Layer 3: identifies Splitter child sub-tickets flagged as expanding beyond the original spec.
 */
export function findScopeExpandingSubtickets(
  subtickets: readonly { readonly title: string; readonly scope_expansion?: boolean }[],
): readonly string[] {
  return subtickets.filter((s) => s.scope_expansion === true).map((s) => s.title);
}

/**
 * Appends an uncovered scope discovery to `.scratch/<feature>/scope-discoveries.md`
 * so the operator can optionally run a 5-minute mid-project `$grill-me` to update `REQ-*` / `OUT-*`.
 */
export function recordScopeDiscovery(params: {
  readonly ticketId: string;
  readonly summary: string;
  readonly source: "reviewer" | "splitter";
  readonly repoRoot?: string;
}): string {
  const repoRoot = params.repoRoot ?? process.cwd();
  const featureSlug = params.ticketId.includes("/") ? params.ticketId.split("/")[0]! : "general";
  const dir = path.join(repoRoot, ".scratch", featureSlug);
  mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, "scope-discoveries.md");
  const header = existsSync(filePath)
    ? readFileSync(filePath, "utf8")
    : `# Discovered Scope Opportunities (${featureSlug})\n\n` +
      `> Uncovered depth surfaced during implementation/review. Run a quick mid-project \`$grill-me\` to either promote items into \`REQ-*\` or explicitly bound them in \`OUT-*\`.\n\n`;
  const stamp = new Date().toISOString().slice(0, 16).replace("T", " ");
  const entry = `- [ ] [${stamp}] (${params.source} on \`${params.ticketId}\`): ${params.summary}\n`;
  if (!header.includes(params.summary)) {
    writeFileSync(filePath, header + entry, "utf8");
  }
  return filePath;
}

export function buildReviewScopeContext(params: {
  readonly ticketId: string;
  readonly ticketMarkdown: string;
  readonly numstatStdout: string;
  readonly measuredRawLines: number;
  readonly lineBudget: number;
  readonly repoRoot?: string;
}): { readonly specContractPrompt: string; readonly scopeAuditPrompt: string } {
  const changedFiles = params.numstatStdout
    .split(/\r?\n/u)
    .map((line) => line.split("\t")[2]?.trim())
    .filter((f): f is string => Boolean(f))
    .map(normalizeNumstatPath);
  const spec = loadSpecForTicket(params.ticketId, params.repoRoot);
  const audit = assessDiffScopeDrift({
    ticketMarkdown: params.ticketMarkdown,
    changedFiles,
    measuredRawLines: params.measuredRawLines,
    lineBudget: params.lineBudget,
  });
  return {
    specContractPrompt: formatSpecContractForPrompt(spec),
    scopeAuditPrompt: audit.summary,
  };
}

export function countOpenScopeDiscoveries(repoRoot = process.cwd()): {
  readonly count: number;
  readonly files: readonly string[];
} {
  const scratchDir = path.join(repoRoot, ".scratch");
  if (!existsSync(scratchDir)) return { count: 0, files: [] };
  let count = 0;
  const files: string[] = [];
  for (const entry of readdirSync(scratchDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = path.join(scratchDir, entry.name, "scope-discoveries.md");
    if (!existsSync(file)) continue;
    const text = readFileSync(file, "utf8");
    const openMatches = text.match(/^- \[ \]/gmu) ?? [];
    if (openMatches.length > 0) {
      count += openMatches.length;
      files.push(path.relative(repoRoot, file).replaceAll("\\", "/"));
    }
  }
  return { count, files };
}
