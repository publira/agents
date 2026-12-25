import { ensureIssueComment, findIssueComment } from "@publira/github";
import type { Octokit, PullRequestLocation } from "@publira/github";
import {
  CONFIG_DIRECTORY,
  CONFIG_FILE_PATHS,
  isUnknownConfigFilePath,
} from "@publira/maintenance-policies";

import type { LogFields } from "#runtime/log.ts";
import { codeBlock } from "#sandbox/code-block.ts";

import { readReviewedPullRequest } from "./read-reviewed-pull-request.ts";
import type { ReviewedPullRequest } from "./read-reviewed-pull-request.ts";

const MARKER = "<!-- chachamaru:unknown-config-files -->";

// GitHub refuses a comment over 65,536 characters.
const MAX_NAMED_FILES = 20;

export type CommentOnUnknownConfigFilesResult = {
  headSha: string;
  /** The files under `.chachamaru/` that the bot does not know. */
  files: string[];
} & (
  | { status: "left"; reason: string }
  | { status: "would-comment" }
  | { status: "commented"; comment: { id: number; created: boolean } }
  | { status: "would-update" | "updated"; comment: { id: number } }
);

export interface CommentOnUnknownConfigFilesOptions extends PullRequestLocation {
  octokit: Octokit;
  /** The pull request as `readReviewedPullRequest` read it. */
  pullRequest: ReviewedPullRequest;
  /** The App's bot login, which comments. */
  botLogin: string;
  /** Decides without changing anything. */
  dryRun?: boolean;
}

const commentBody = (files: readonly string[]) => {
  if (files.length === 0) {
    return `${MARKER}\n\nThis pull request no longer adds or changes a file under \`${CONFIG_DIRECTORY}\` that Chachamaru does not know.`;
  }

  const more = files.length - MAX_NAMED_FILES;
  const known = CONFIG_FILE_PATHS.map((path) => `\`${path}\``).join(" and ");

  return [
    MARKER,
    `Chachamaru does not know these files under \`${CONFIG_DIRECTORY}\` that this pull request adds or changes, and ignores them:`,
    // The author chooses the names, so they are shown as code only.
    codeBlock(files.slice(0, MAX_NAMED_FILES).join("\n"), "text"),
    ...(more > 0 ? [`And ${more} more.`] : []),
    `It reads only ${known}. Rename a file whose name is misspelled. This comment blocks nothing.`,
  ].join("\n\n");
};

type Plan =
  | { action: "leave"; reason: string }
  | { action: "comment"; body: string }
  | { action: "update"; body: string; id: number };

/**
 * Names the files under `.chachamaru/` that a pull request adds or changes and
 * the bot does not know, such as a misspelled one, in a comment. It requests
 * no changes, since a later version of the bot may read them. A pull request
 * gets one such comment, which the bot edits when the files change.
 */
export const commentOnUnknownConfigFiles = async (
  options: CommentOnUnknownConfigFilesOptions
): Promise<CommentOnUnknownConfigFilesResult> => {
  const {
    octokit,
    owner,
    repo,
    pullNumber,
    botLogin,
    dryRun = false,
  } = options;

  let { pullRequest } = options;

  const unknownFiles = () => pullRequest.files.filter(isUnknownConfigFilePath);

  const commentOptions = {
    author: botLogin,
    issueNumber: pullNumber,
    marker: MARKER,
    owner,
    repo,
  };

  const plan = async (): Promise<Plan> => {
    if (!pullRequest.open || pullRequest.draft) {
      return {
        action: "leave",
        reason: pullRequest.open ? "it is a draft" : "it is not open",
      };
    }

    if (pullRequest.author === botLogin) {
      return { action: "leave", reason: "the bot opened it" };
    }

    const files = unknownFiles();

    if (
      files.length === 0 &&
      pullRequest.listedFileCount < pullRequest.changedFileCount
    ) {
      return {
        action: "leave",
        reason: `GitHub lists only ${pullRequest.listedFileCount} of its ${pullRequest.changedFileCount} changed files`,
      };
    }

    const body = commentBody(files);

    const existing = await findIssueComment(octokit, {
      ...commentOptions,
      body,
    });

    if (existing === undefined) {
      return files.length === 0
        ? {
            action: "leave",
            reason: `it changes no file under ${CONFIG_DIRECTORY} that the bot does not know`,
          }
        : { action: "comment", body };
    }

    return existing.body.replaceAll("\r\n", "\n").trim() === body
      ? { action: "leave", reason: "the comment already says so" }
      : { action: "update", id: existing.id, body };
  };

  const read = () => ({ files: unknownFiles(), headSha: pullRequest.headSha });

  let next = await plan();

  if (next.action !== "leave" && !dryRun) {
    // A later push may have been handled since the pull request was read.
    pullRequest = await readReviewedPullRequest(octokit, options);
    next = await plan();
  }

  if (next.action === "leave") {
    return { ...read(), reason: next.reason, status: "left" };
  }

  if (next.action === "comment") {
    return dryRun
      ? { ...read(), status: "would-comment" }
      : {
          ...read(),
          comment: await ensureIssueComment(octokit, {
            ...commentOptions,
            body: next.body,
          }),
          status: "commented",
        };
  }

  const { body, id } = next;

  if (!dryRun) {
    await octokit.rest.issues.updateComment({
      comment_id: id,
      body,
      owner,
      repo,
    });
  }

  return {
    ...read(),
    comment: { id },
    status: dryRun ? "would-update" : "updated",
  };
};

/** The fields of a result to log. */
export const summarizeCommentOnUnknownConfigFilesResult = (
  result: CommentOnUnknownConfigFilesResult
): LogFields => ({
  comment: "comment" in result ? result.comment.id : undefined,
  commentCreated:
    result.status === "commented" ? result.comment.created : undefined,
  files: result.files,
  headSha: result.headSha,
  modelInvoked: false,
  reason: "reason" in result ? result.reason : undefined,
  status: result.status,
});
