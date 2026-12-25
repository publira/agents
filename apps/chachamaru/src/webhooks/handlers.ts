import type { StartLintFix } from "#jobs/lint-fix-session.ts";

import { createAgentAssistedPullRequestHandlers } from "./agent-assisted-pull-requests.ts";
import { createApprovalCommandHandlers } from "./approval-commands.ts";
import { createCodexReviewHandlers } from "./codex-reviews.ts";
import { createOpenedIssueHandlers } from "./opened-issues.ts";
import { createParentIssueHandlers } from "./parent-issues.ts";
import { combineWebhookHandlers } from "./receive-webhook.ts";
import type { WebhookHandlers } from "./receive-webhook.ts";
import { createReleaseAgeExemptionHandlers } from "./release-age-exemptions.ts";
import { createReleaseHandlers } from "./releases.ts";
import { createRenovateUpdateHandlers } from "./renovate-updates.ts";
import { createReviewSizeLabelHandlers } from "./review-size-labels.ts";
import { createTrimCommandHandlers } from "./trim-commands.ts";

/**
 * The handlers the bot runs, by event name. Subscribe the GitHub App to an
 * event only once it has a handler here; the others are acknowledged and
 * dropped.
 */
export const createWebhookHandlers = ({
  startLintFix,
}: {
  startLintFix: StartLintFix;
}): WebhookHandlers =>
  combineWebhookHandlers(
    createAgentAssistedPullRequestHandlers(),
    createApprovalCommandHandlers(),
    createCodexReviewHandlers(),
    createOpenedIssueHandlers(),
    createParentIssueHandlers(),
    createReleaseAgeExemptionHandlers(),
    createReleaseHandlers(),
    createRenovateUpdateHandlers({ startLintFix }),
    createReviewSizeLabelHandlers(),
    createTrimCommandHandlers()
  );
