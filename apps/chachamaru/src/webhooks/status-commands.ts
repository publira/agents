import {
  answerStatusCommand,
  summarizeAnswerStatusCommandResult,
} from "#jobs/answer-status-command.ts";
import { readSettings } from "#runtime/settings.ts";

import { createPullRequestCommandHandler } from "./pull-request-command.ts";
import type { SelectiveWebhookHandler } from "./receive-webhook.ts";

export interface StatusCommandHandlerOptions {
  answer: typeof answerStatusCommand;
  /** Reads the settings for each delivery. */
  readSettings: typeof readSettings;
}

/**
 * The handler that takes a new comment on any pull request as a maintainer's
 * command to tell what the bot makes of it, by event name. Tests replace the
 * job.
 */
export const createStatusCommandHandlers = ({
  answer = answerStatusCommand,
  readSettings: read = readSettings,
}: Partial<StatusCommandHandlerOptions> = {}): Record<
  "issue_comment",
  SelectiveWebhookHandler
> => ({
  issue_comment: createPullRequestCommandHandler({
    command: "status",
    job: "answer-status-command",
    readSettings: read,
    run: async (request, { renovateAutoMerge }) =>
      summarizeAnswerStatusCommandResult(
        await answer({ ...request, renovateAutoMerge })
      ),
    subject: "Status command",
  }),
});
