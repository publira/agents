import { isApprovalCommand } from "@publira/maintenance-policies";
import { z } from "zod";

import {
  approveOnCommand,
  summarizeApproveOnCommandResult,
} from "#jobs/approve-on-command.ts";
import { loggableFailure, withFields } from "#runtime/log.ts";
import { readSettings } from "#runtime/settings.ts";

import type { WebhookHandler } from "./receive-webhook.ts";

const issueCommentEvent = z.object({
  action: z.string(),
  comment: z.object({
    body: z.string().nullable(),
    created_at: z.coerce.date(),
    html_url: z.string(),
    id: z.number(),
    user: z.object({ login: z.string(), type: z.string() }).nullable(),
  }),
  installation: z.object({ id: z.number() }),
  issue: z.object({
    number: z.number(),
    // Only a pull request's comments carry it.
    pull_request: z.looseObject({}).optional(),
  }),
  repository: z.object({
    name: z.string(),
    owner: z.object({ login: z.string() }),
  }),
});

export interface ApprovalCommandHandlerOptions {
  approve: typeof approveOnCommand;
  /** Reads the settings for each delivery. */
  readSettings: typeof readSettings;
}

/**
 * The handler that takes a new comment on any pull request as a maintainer's
 * command to approve it, by event name. A comment that is not the command is
 * dropped without a line in the log; the job decides whether the command
 * counts. Tests replace it.
 */
export const createApprovalCommandHandlers = ({
  approve = approveOnCommand,
  readSettings: read = readSettings,
}: Partial<ApprovalCommandHandlerOptions> = {}): Record<
  "issue_comment",
  WebhookHandler
> => ({
  async issue_comment(delivery, { app, log }) {
    const payload = issueCommentEvent.parse(delivery.payload);
    const { comment, issue } = payload;

    if (
      payload.action !== "created" ||
      issue.pull_request === undefined ||
      comment.user === null
    ) {
      return;
    }

    const body = comment.body ?? "";
    const botLogin = await app.getBotLogin();

    if (!isApprovalCommand(body, botLogin)) {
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
      job: "approve-on-command",
      owner: location.owner,
      pullRequest: location.pullNumber,
      repo: location.repo,
      requestAuthor: comment.user.login,
      requestComment: comment.id,
    });

    try {
      const result = await approve({
        ...location,
        comment: {
          author: comment.user,
          createdAt: comment.created_at,
          id: comment.id,
          url: comment.html_url,
          body,
        },
        octokit: await app.getInstallationOctokit(payload.installation.id),
        botLogin,
        dryRun,
      });

      jobLog(
        "info",
        "Approval command evaluated",
        summarizeApproveOnCommandResult(result)
      );
    } catch (error) {
      jobLog("error", "Approval command failed", {
        ...loggableFailure.safeParse(error).data,
        modelInvoked: false,
      });
    }
  },
});
