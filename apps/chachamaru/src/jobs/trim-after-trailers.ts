import { getPullRequestRevision } from "@publira/github";
import type { Octokit } from "@publira/github";
import { evaluateTrailerTrim } from "@publira/maintenance-policies";

import type { LogFields } from "#runtime/log.ts";

import { shortSha } from "./own-approval.ts";
import { readAgentAssistedPullRequest } from "./read-agent-assisted-pull-request.ts";
import { receiveCommand } from "./receive-command.ts";
import type { AcknowledgeCommand, CommandComment } from "./receive-command.ts";

export type TrimAfterTrailersResult =
  | { status: "skipped"; headSha?: string; reason: string }
  | {
      status: "would-trim" | "trimmed";
      headSha: string;
      /** How much it cut off the description, in UTF-16 code units. */
      removedLength: number;
    };

export interface TrimAfterTrailersOptions {
  octokit: Octokit;
  owner: string;
  repo: string;
  pullNumber: number;
  /** The App's bot login, which a command mentions. */
  botLogin: string;
  /** The new comment on the pull request. */
  comment: CommandComment;
  acknowledge: AcknowledgeCommand;
  /** Decides without editing the description. */
  dryRun?: boolean;
}

/**
 * Cuts a pull request's description after its block of trailers because a
 * maintainer said so in a new comment that gives the command. What is cut, and
 * whether anything is, is for `evaluateTrailerTrim` to decide, from the
 * description and the commits as they are now. No model is asked, and no
 * review is changed: the edit leads to a `pull_request` event, on which
 * `reviewAgentDisclosures` runs as after anyone's edit.
 *
 * The command is for the description the maintainer saw, so an edit after the
 * comment voids it. The bot's own is such an edit, so a comment cuts a
 * description once at most, whatever is added to it later. GitHub cannot edit
 * a description on the condition that it is unchanged, so the time of its last
 * edit is read after the description, right before the write.
 */
export const trimAfterTrailers = async (
  options: TrimAfterTrailersOptions
): Promise<TrimAfterTrailersResult> => {
  const { octokit, owner, repo, pullNumber, comment, dryRun = false } = options;

  const commandRefusal = await receiveCommand("trim-after-trailers", options);

  if (commandRefusal !== undefined) {
    return { reason: commandRefusal, status: "skipped" };
  }

  const pullRequest = await readAgentAssistedPullRequest(octokit, options);
  const { headSha } = pullRequest;
  const verdict = evaluateTrailerTrim(pullRequest);

  if (verdict.action === "leave") {
    return { headSha, reason: verdict.reason, status: "skipped" };
  }

  const revision = await getPullRequestRevision(octokit, options);

  if (revision.headSha !== headSha) {
    return {
      headSha,
      reason: `the head moved to ${shortSha(revision.headSha)} meanwhile`,
      status: "skipped",
    };
  }

  // Both times are in whole seconds, so equal ones leave the order open.
  if (
    revision.bodyEditedAt !== undefined &&
    revision.bodyEditedAt.getTime() >= comment.createdAt.getTime()
  ) {
    return {
      headSha,
      reason: "the description was edited after the comment",
      status: "skipped",
    };
  }

  const removedLength = pullRequest.body.length - verdict.body.length;

  if (dryRun) {
    return { headSha, removedLength, status: "would-trim" };
  }

  await octokit.rest.pulls.update({
    body: verdict.body,
    pull_number: pullNumber,
    owner,
    repo,
  });

  return { headSha, removedLength, status: "trimmed" };
};

/** The fields of a result to log, without any of the description. */
export const summarizeTrimAfterTrailersResult = (
  result: TrimAfterTrailersResult
): LogFields => ({
  headSha: result.headSha,
  modelInvoked: false,
  reason: "reason" in result ? result.reason : undefined,
  removedLength: "removedLength" in result ? result.removedLength : undefined,
  status: result.status,
});
