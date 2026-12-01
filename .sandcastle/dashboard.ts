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
