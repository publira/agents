import { createAgentAssistedPullRequestHandlers } from "./agent-assisted-pull-requests.ts";
import { createApprovalCommandHandlers } from "./approval-commands.ts";
import { createCodexReviewHandlers } from "./codex-reviews.ts";
import { createOpenedIssueHandlers } from "./opened-issues.ts";
import { createParentIssueHandlers } from "./parent-issues.ts";
import type { WebhookHandlerSets, WebhookHandlers } from "./receive-webhook.ts";
import { createReleaseAgeExemptionHandlers } from "./release-age-exemptions.ts";
import { createReleaseHandlers } from "./releases.ts";
import { createRenovateUpdateHandlers } from "./renovate-updates.ts";
import type { RenovateUpdateHandlerOptions } from "./renovate-updates.ts";
import { createReviewSizeLabelHandlers } from "./review-size-labels.ts";
import { createStatusCommandHandlers } from "./status-commands.ts";
import { createTrimCommandHandlers } from "./trim-commands.ts";

/**
 * The handlers that run as the steps of a delivery's workflow, by event name,
 * in sets by the name their step and their lines in the log carry. A step
 * that fails is tried again, so a handler here needs nothing of the request
 * that delivered the event. Subscribe the GitHub App to an event only once
 * it has a handler, here or below; the others are acknowledged and dropped.
 */
export const createWebhookStepHandlers = (): WebhookHandlerSets => ({
  "agent-assisted-pull-requests": createAgentAssistedPullRequestHandlers(),
  "approval-commands": createApprovalCommandHandlers(),
  "codex-reviews": createCodexReviewHandlers(),
  "opened-issues": createOpenedIssueHandlers(),
  "parent-issues": createParentIssueHandlers(),
  "release-age-exemptions": createReleaseAgeExemptionHandlers(),
  releases: createReleaseHandlers(),
  "review-size-labels": createReviewSizeLabelHandlers(),
  "status-commands": createStatusCommandHandlers(),
  "trim-commands": createTrimCommandHandlers(),
});

/**
 * The handlers that run in the function of the request, by event name:
 * those of the Renovate updates, whose jobs that need a sandbox run in the
 * `sessions` they start, which only a route of the channel can. Nothing
 * tries them again; the hourly sweep takes up what they miss.
 */
export const createSessionWebhookHandlers = (
  sessions: Pick<
    RenovateUpdateHandlerOptions,
    "isRegenerating" | "startLintFix" | "startRegeneration"
  >
): WebhookHandlers => createRenovateUpdateHandlers(sessions);
