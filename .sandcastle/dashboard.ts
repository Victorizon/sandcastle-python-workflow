/**
 * Shared stop-reason labels & `scripts/check.py` metric parser (`.sandcastle/dashboard.ts`).
 */

export type StopReason =
  | "review_limit_reached"
  | "infrastructure_error"
  | "verification_failed"
  | "watchdog_limit_reached"
  | "tamper_blocked"
  | "decision_needed";

export const STOP_REASON_LABELS: Record<StopReason, string> = {
  review_limit_reached: "Review limit reached",
  infrastructure_error: "Infrastructure error",
  verification_failed: "Verification failed",
  watchdog_limit_reached: "Watchdog limit reached",
  tamper_blocked: "Tamper blocked",
  decision_needed: "Decision needed",
};

export function parseCheckMetrics(output: string): {
  coveragePercent: number | null;
  mutationScore: number | null;
} {
  const covMatch = /Coverage floor PASS:\s*([0-9]+(?:\.[0-9]+)?)%/u.exec(output);
  const mutMatch = /Mutation score:\s*\d+\/\d+\s*killed\s*\(([0-9]+(?:\.[0-9]+)?)%\)/u.exec(output);
  return {
    coveragePercent: covMatch?.[1] ? Number.parseFloat(covMatch[1]) : null,
    mutationScore: mutMatch?.[1] ? Number.parseFloat(mutMatch[1]) : null,
  };
}

export function parseVerifyReport(
  stdout: string,
  candidateSha: string | null,
): { readonly verifySummary: string; readonly adversarialScanReport: string } {
  const metrics = parseCheckMetrics(stdout);
  const testMatch = /(\d+)\s+passed\b/u.exec(stdout);
  const mutMatch = /Mutation score:[ \t]*([^\r\n]+)/u.exec(stdout);
  const mutText = mutMatch?.[1]?.trim();
  const parts = [
    `check.py PASSED on ${candidateSha ?? "HEAD"}`,
    testMatch?.[1] ? `${testMatch[1]} tests passed` : null,
    metrics.coveragePercent !== null ? `coverage ${metrics.coveragePercent.toFixed(2)}%` : null,
    mutText ? `mutation ${mutText}` : null,
  ].filter((p): p is string => p !== null);

  const marker = "=== Deterministic Adversarial Scan ===";
  const markerIdx = stdout.indexOf(marker);
  const adversarialScanReport =
    markerIdx >= 0 ? stdout.slice(markerIdx).trim() : "(adversarial scan output unavailable)";
  return { verifySummary: parts.join(" | "), adversarialScanReport };
}
