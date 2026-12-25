import {
  trimAfterTrailers,
  summarizeTrimAfterTrailersResult,
} from "#jobs/trim-after-trailers.ts";
import { readSettings } from "#runtime/settings.ts";

import { createPullRequestCommandHandler } from "./pull-request-command.ts";
import type { SelectiveWebhookHandler } from "./receive-webhook.ts";

export interface TrimCommandHandlerOptions {
  trim: typeof trimAfterTrailers;
  /** Reads the settings for each delivery. */
  readSettings: typeof readSettings;
}

/**
 * The handler that takes a new comment on any pull request as a maintainer's
 * command to cut its description after the trailers, by event name. Tests
 * replace the job.
 */
export const createTrimCommandHandlers = ({
  trim = trimAfterTrailers,
  readSettings: read = readSettings,
}: Partial<TrimCommandHandlerOptions> = {}): Record<
  "issue_comment",
  SelectiveWebhookHandler
> => ({
  issue_comment: createPullRequestCommandHandler({
    command: "trim-after-trailers",
    job: "trim-after-trailers",
    readSettings: read,
    run: async (request) =>
      summarizeTrimAfterTrailersResult(await trim(request)),
    subject: "Trim command",
  }),
});
