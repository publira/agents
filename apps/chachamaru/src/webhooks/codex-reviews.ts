import { isCodexReviewSummary } from "@publira/maintenance-policies";
import { z } from "zod";

import {
  approveOnCodexReview,
  summarizeApproveOnCodexReviewResult,
} from "#jobs/approve-on-codex-review.ts";
import { loggableFailure, withFields } from "#runtime/log.ts";
import { readSettings } from "#runtime/settings.ts";

import { defineWebhookHandler } from "./receive-webhook.ts";
import type { SelectiveWebhookHandler } from "./receive-webhook.ts";

const issueCommentEvent = z.object({
  action: z.string(),
  comment: z.object({
    body: z.string().nullable(),
    id: z.number(),
    user: z.object({ login: z.string() }).nullable(),
  }),
  installation: z.object({ id: z.number() }),
  issue: z.object({
    number: z.number(),
    // Only a pull request's comments carry it.
    pull_request: z.object({}).optional(),
  }),
  repository: z.object({
    name: z.string(),
    owner: z.object({ login: z.string() }),
  }),
});

// Codex posts its summary when a review starts, and edits it afterwards.
const ACTIONS = new Set(["created", "edited"]);

export interface CodexReviewHandlerOptions {
  approve: typeof approveOnCodexReview;
  /** Reads the settings for each delivery. */
  readSettings: typeof readSettings;
}

/**
 * The handler that takes up Codex's review summary on a pull request, by
 * event name. Another comment is dropped without a line in the log. The event
 * only tells when to look: the job reads the summary itself, and who wrote it,
 * from GitHub. A failure of the job is logged and passed on. Tests replace
 * the job.
 */
export const createCodexReviewHandlers = ({
  approve = approveOnCodexReview,
  readSettings: read = readSettings,
}: Partial<CodexReviewHandlerOptions> = {}): Record<
  "issue_comment",
  SelectiveWebhookHandler
> => ({
  issue_comment: defineWebhookHandler(
    issueCommentEvent,
    async (payload, { app, log }) => {
      const { comment, issue } = payload;

      if (
        !ACTIONS.has(payload.action) ||
        issue.pull_request === undefined ||
        comment.user === null ||
        !isCodexReviewSummary(comment.body ?? "", comment.user.login)
      ) {
        return;
      }

      const { dryRun } = read(log);

      const location = {
        owner: payload.repository.owner.login,
        pullNumber: issue.number,
        repo: payload.repository.name,
      };

      const jobLog = withFields(log, {
        dryRun,
        installation: payload.installation.id,
        job: "approve-on-codex-review",
        owner: location.owner,
        pullRequest: location.pullNumber,
        repo: location.repo,
      });

      try {
        const result = await approve({
          ...location,
          botLogin: await app.getBotLogin(),
          octokit: await app.getInstallationOctokit(payload.installation.id),
          dryRun,
        });

        const summary = summarizeApproveOnCodexReviewResult(result);

        // A failure to minimize the dismissed approvals or to resolve Codex's
        // threads leaves the new approval standing.
        jobLog(
          (summary.minimizeError ?? summary.resolveError) === undefined
            ? "info"
            : "warn",
          "Codex review evaluated",
          summary
        );
      } catch (error) {
        jobLog("error", "Codex review evaluation failed", {
          ...loggableFailure.safeParse(error).data,
          modelInvoked: false,
        });

        throw error;
      }
    }
  ),
});
