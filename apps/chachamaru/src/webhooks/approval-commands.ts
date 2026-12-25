import {
  approveOnCommand,
  summarizeApproveOnCommandResult,
} from "#jobs/approve-on-command.ts";
import { readSettings } from "#runtime/settings.ts";

import { createPullRequestCommandHandler } from "./pull-request-command.ts";
import type { SelectiveWebhookHandler } from "./receive-webhook.ts";

export interface ApprovalCommandHandlerOptions {
  approve: typeof approveOnCommand;
  /** Reads the settings for each delivery. */
  readSettings: typeof readSettings;
}

/**
 * The handler that takes a new comment on any pull request as a maintainer's
 * command to approve it, by event name. Tests replace the job.
 */
export const createApprovalCommandHandlers = ({
  approve = approveOnCommand,
  readSettings: read = readSettings,
}: Partial<ApprovalCommandHandlerOptions> = {}): Record<
  "issue_comment",
  SelectiveWebhookHandler
> => ({
  issue_comment: createPullRequestCommandHandler({
    command: "approve",
    job: "approve-on-command",
    readSettings: read,
    run: async (request) =>
      summarizeApproveOnCommandResult(await approve(request)),
    subject: "Approval command",
  }),
});
