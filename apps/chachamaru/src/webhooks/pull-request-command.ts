import type { Octokit } from "@publira/github";
import { isBotCommand } from "@publira/maintenance-policies";
import type { BotCommand } from "@publira/maintenance-policies";
import { z } from "zod";

import type {
  AcknowledgeCommand,
  CommandComment,
} from "#jobs/receive-command.ts";
import { loggableFailure, withFields } from "#runtime/log.ts";
import type { LogFields } from "#runtime/log.ts";
import type { readSettings, Settings } from "#runtime/settings.ts";

import { createCommandAcknowledgement } from "./command-acknowledgement.ts";
import { defineWebhookHandler } from "./receive-webhook.ts";
import type { SelectiveWebhookHandler } from "./receive-webhook.ts";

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
    pull_request: z.object({}).optional(),
  }),
  repository: z.object({
    name: z.string(),
    owner: z.object({ login: z.string() }),
  }),
});

export interface PullRequestCommandOptions {
  command: BotCommand;
  /** The job's name in the logs. */
  job: string;
  /** What the job's lines in the logs start with. */
  subject: string;
  /** Runs the job on a command and returns the fields of its result to log. */
  run: (
    request: {
      octokit: Octokit;
      owner: string;
      repo: string;
      pullNumber: number;
      botLogin: string;
      comment: CommandComment;
      acknowledge: AcknowledgeCommand;
      dryRun: boolean;
    },
    /** The settings of the delivery, for a job that needs more of them. */
    settings: Settings
  ) => Promise<LogFields>;
  /** Reads the settings for each delivery. */
  readSettings: typeof readSettings;
}

/**
 * The handler of `issue_comment` that takes a new comment on any pull request
 * as a maintainer's command. A comment that is not the command is dropped
 * without a line in the log; the job decides whether the command counts. A
 * failure of the job is logged and passed on.
 */
export const createPullRequestCommandHandler = ({
  command,
  job,
  subject,
  run,
  readSettings: read,
}: PullRequestCommandOptions): SelectiveWebhookHandler =>
  defineWebhookHandler(issueCommentEvent, async (payload, { app, log }) => {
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

    if (!isBotCommand(body, command, botLogin)) {
      return;
    }

    const settings = read(log);
    const { dryRun } = settings;

    const location = {
      owner: payload.repository.owner.login,
      pullNumber: issue.number,
      repo: payload.repository.name,
    };

    const jobLog = withFields(log, {
      dryRun,
      job,
      installation: payload.installation.id,
      owner: location.owner,
      pullRequest: location.pullNumber,
      repo: location.repo,
      requestAuthor: comment.user.login,
      requestComment: comment.id,
    });

    try {
      const octokit = await app.getInstallationOctokit(payload.installation.id);

      const summary = await run(
        {
          ...location,
          acknowledge: createCommandAcknowledgement({
            commentId: comment.id,
            log: jobLog,
            owner: location.owner,
            repo: location.repo,
            dryRun,
            octokit,
          }),
          comment: {
            author: comment.user,
            createdAt: comment.created_at,
            id: comment.id,
            url: comment.html_url,
            body,
          },
          botLogin,
          dryRun,
          octokit,
        },
        settings
      );

      // A failure to minimize the bot's reviews undoes nothing the command did.
      jobLog(
        summary.minimizeError === undefined ? "info" : "warn",
        `${subject} evaluated`,
        summary
      );
    } catch (error) {
      jobLog("error", `${subject} failed`, {
        ...loggableFailure.safeParse(error).data,
        modelInvoked: false,
      });

      throw error;
    }
  });
