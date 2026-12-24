import { ensureIssueCommentReaction } from "@publira/github";
import type { Octokit } from "@publira/github";

import type { AcknowledgeCommand } from "#jobs/receive-command.ts";
import { loggableFailure, withFields } from "#runtime/log.ts";
import type { Log } from "#runtime/log.ts";

export interface CommandAcknowledgementOptions {
  octokit: Octokit;
  owner: string;
  repo: string;
  /** The comment that may give a command. */
  commentId: number;
  /** Logs what the bot would do without reacting. */
  dryRun: boolean;
  /** The log of the command's own job, whose fields identify the comment. */
  log: Log;
}

/**
 * How the handler of a command has its job acknowledge the comment: with an
 * `eyes` reaction, which says that the bot received the command and nothing
 * about what comes of it. A failure is logged here and goes no further, so
 * that it cannot keep the job from carrying out the command.
 */
export const createCommandAcknowledgement =
  ({
    octokit,
    owner,
    repo,
    commentId,
    dryRun,
    log,
  }: CommandAcknowledgementOptions): AcknowledgeCommand =>
  async () => {
    const reactionLog = withFields(log, {
      job: "acknowledge-command",
      modelInvoked: false,
    });

    if (dryRun) {
      reactionLog("info", "Command acknowledgement evaluated", {
        status: "would-acknowledge",
      });

      return;
    }

    try {
      const reaction = await ensureIssueCommentReaction(octokit, {
        content: "eyes",
        commentId,
        owner,
        repo,
      });

      reactionLog("info", "Command acknowledgement evaluated", {
        reaction: reaction.id,
        reactionCreated: reaction.created,
        status: "acknowledged",
      });
    } catch (error) {
      const failure = loggableFailure.safeParse(error).data;

      reactionLog("warn", "Command acknowledgement failed", {
        error: failure?.error,
        errorStatus: failure?.status,
        status: "failed",
      });
    }
  };
