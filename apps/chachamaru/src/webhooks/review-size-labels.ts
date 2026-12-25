import { z } from "zod";

import {
  labelReviewSize,
  summarizeLabelReviewSizeResult,
} from "#jobs/label-review-size.ts";
import { loggableFailure, withFields } from "#runtime/log.ts";
import { readSettings } from "#runtime/settings.ts";

import { defineWebhookHandler } from "./receive-webhook.ts";
import type { SelectiveWebhookHandler } from "./receive-webhook.ts";

const pullRequestEvent = z.object({
  action: z.string(),
  installation: z.object({ id: z.number() }),
  pull_request: z.object({ number: z.number() }),
  repository: z.object({
    name: z.string(),
    owner: z.object({ login: z.string() }),
  }),
});

// The actions that ask for a review. A push is not one: the label is a
// snapshot of the moment the review was asked for. The job leaves a draft
// alone, which asks once it is ready.
const REVIEW_REQUESTING_ACTIONS = new Set(["opened", "ready_for_review"]);

export interface ReviewSizeLabelHandlerOptions {
  label: typeof labelReviewSize;
  /** Reads the settings for each delivery. */
  readSettings: typeof readSettings;
}

/**
 * The handler that labels a pull request with its expected review size once
 * it asks for a review, by event name. A failure of the job is logged and
 * passed on. Tests replace the job.
 */
export const createReviewSizeLabelHandlers = ({
  label = labelReviewSize,
  readSettings: readCurrentSettings = readSettings,
}: Partial<ReviewSizeLabelHandlerOptions> = {}): Record<
  "pull_request",
  SelectiveWebhookHandler
> => ({
  pull_request: defineWebhookHandler(
    pullRequestEvent,
    async (
      { action, installation, pull_request, repository },
      { app, log }
    ) => {
      if (!REVIEW_REQUESTING_ACTIONS.has(action)) {
        return;
      }

      const { dryRun } = readCurrentSettings(log);

      const location = {
        owner: repository.owner.login,
        pullNumber: pull_request.number,
        repo: repository.name,
      };

      const jobLog = withFields(log, {
        dryRun,
        installation: installation.id,
        job: "label-review-size",
        owner: location.owner,
        pullRequest: location.pullNumber,
        repo: location.repo,
      });

      try {
        const result = await label({
          ...location,
          dryRun,
          octokit: await app.getInstallationOctokit(installation.id),
        });

        jobLog(
          "info",
          "Review size label evaluated",
          summarizeLabelReviewSizeResult(result)
        );
      } catch (error) {
        jobLog("error", "Review size label evaluation failed", {
          ...loggableFailure.safeParse(error).data,
          modelInvoked: false,
        });

        throw error;
      }
    }
  ),
});
