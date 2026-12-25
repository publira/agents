import { defineState } from "eve/context";

import type { LintFindingsStopReason } from "#ai/lint-findings.ts";
import type { LintFixAttempt } from "#jobs/apply-lint-fixes.ts";

/** What a session of the lint fix remembers between its hooks. */
export interface LintFixState {
  /** The automatic fix, once it left findings for the model. */
  attempt?: LintFixAttempt;
  /** When the model started, in milliseconds since the epoch. */
  startedAt: number;
  /** Which of the job's limits stopped the model, if one did. */
  stopReason?: LintFindingsStopReason;
  /** The model calls that failed, for the log. */
  failedCalls: string[];
}

export const lintFixState = defineState<LintFixState>(
  "chachamaru.lint-fix",
  () => ({ failedCalls: [], startedAt: 0 })
);
