import {
  ensureIssueComment,
  findMarkedIssueComment,
  minimizeIssueComment,
  unminimizeIssueComment,
} from "@publira/github";
import type { Octokit, PullRequestLocation } from "@publira/github";
import { REGENERATION_CONFIG_PATH } from "@publira/maintenance-policies";

import type { LogFields } from "#runtime/log.ts";
import { codeBlock, codeSpan } from "#sandbox/code-block.ts";
import { tail } from "#sandbox/git.ts";

import type {
  RegenerateGeneratedOutputResult,
  RegenerationTargetResult,
} from "./regenerate-generated-output.ts";

const MARKER = "<!-- chachamaru:regeneration-failure -->";

// GitHub refuses a comment over 65,536 characters. A code block takes at most
// three times its text, whose fences outgrow every run of backticks in it.
const MAX_QUOTED_OUTPUT = 20_000;

// What `timeout` ends a command with that ran out of time.
const TIMED_OUT = 124;

export type RegenerationCommentResult =
  | { status: "left"; reason: string }
  | { status: "would-comment"; body: string }
  | { status: "commented"; comment: { id: number; created: boolean } }
  | { status: "would-update"; comment: { id: number }; body: string }
  | {
      status: "resolved" | "updated" | "would-resolve";
      comment: { id: number };
    };

interface RegenerationCommentOptions extends PullRequestLocation {
  octokit: Octokit;
  /** The App's bot login, which comments. */
  botLogin: string;
  /** Decides without changing anything. */
  dryRun?: boolean;
}

export interface ResolveRegenerationFailureOptions extends RegenerationCommentOptions {
  /** The head whose output is current. */
  headSha: string;
}

export interface CommentOnRegenerationFailureOptions extends RegenerationCommentOptions {
  result: RegenerateGeneratedOutputResult;
}

type Failure = Extract<
  RegenerationTargetResult,
  { status: "error" | "failed" }
>;

const STEPS = {
  command: "its `command` failed",
  fetch: "fetching the head failed",
  setup: "a `setup` command failed",
};

const describeFailure = (failure: Failure, outputLimit: number): string => {
  const target = `**Target ${codeSpan(failure.target)}**`;

  if (failure.status === "error") {
    // The bot's own error is not quoted: it can name what the commands and
    // the platform do not show, such as the command line of the fetch.
    return `${target}: the regeneration stopped on an error of the bot, which its log names.`;
  }

  const { exitCode, output, step } = failure;
  const timedOut = exitCode === TIMED_OUT ? " (it ran out of time)" : "";
  const failed = `${target}: ${STEPS[step]} with exit code ${exitCode}${timedOut}`;

  // GitHub keeps no carriage return on its own, such as a progress bar's, and
  // the comment is compared with what it kept. Cutting the output can also
  // leave half of a character.
  const quoted = tail(output.replaceAll(/\r\n?/gu, "\n").trim(), outputLimit)
    .toWellFormed()
    .trim();

  return quoted === ""
    ? `${failed} and no output.`
    : `${failed}. The end of the output:\n\n${codeBlock(quoted, "text")}`;
};

const commentBody = (headSha: string, failures: readonly Failure[]): string => {
  const outputLimit = Math.floor(MAX_QUOTED_OUTPUT / failures.length);

  return [
    MARKER,
    `Chachamaru could not regenerate the output of the targets below on ${headSha}, and left it as it is. \`${REGENERATION_CONFIG_PATH}\` on the base branch declares what it runs. It tries again when the head changes and every hour, and updates this comment when that fails too.`,
    ...failures.map((failure) => describeFailure(failure, outputLimit)),
  ].join("\n\n");
};

const findComment = ({
  octokit,
  owner,
  repo,
  pullNumber,
  botLogin,
}: RegenerationCommentOptions) =>
  findMarkedIssueComment(octokit, {
    author: botLogin,
    issueNumber: pullNumber,
    marker: MARKER,
    owner,
    repo,
  });

/**
 * Why the comment has to stay as it is: a run that a newer head overtook has
 * nothing to say about the pull request any more.
 */
const findObjection = async (
  { octokit, owner, repo, pullNumber }: RegenerationCommentOptions,
  headSha: string
): Promise<string | undefined> => {
  const { data: pullRequest } = await octokit.rest.pulls.get({
    pull_number: pullNumber,
    owner,
    repo,
  });

  if (pullRequest.state !== "open") {
    return "the pull request is closed";
  }

  return pullRequest.head.sha === headSha ? undefined : "the head moved";
};

/**
 * Minimizes the bot's comment on a failed regeneration as resolved, once the
 * head's output is current. A later failure shows it again.
 */
export const resolveRegenerationFailure = async (
  options: ResolveRegenerationFailureOptions
): Promise<RegenerationCommentResult> => {
  const { octokit, headSha, dryRun = false } = options;
  const comment = await findComment(options);

  if (comment === undefined || comment.isMinimized) {
    return { reason: "no comment tells of a failure", status: "left" };
  }

  const objection = await findObjection(options, headSha);

  if (objection !== undefined) {
    return { reason: objection, status: "left" };
  }

  if (!dryRun) {
    await minimizeIssueComment(octokit, comment.nodeId, "RESOLVED");
  }

  return {
    comment: { id: comment.id },
    status: dryRun ? "would-resolve" : "resolved",
  };
};

/** Posts the comment, or brings the one there is up to date. */
const tellMaintainers = async (
  options: RegenerationCommentOptions,
  body: string,
  headSha: string
): Promise<RegenerationCommentResult> => {
  const { octokit, owner, repo, pullNumber, botLogin, dryRun } = options;
  const existing = await findComment(options);

  const isCurrent =
    existing?.body.replaceAll("\r\n", "\n").trim() === body.trim();

  if (existing !== undefined && isCurrent && !existing.isMinimized) {
    return { reason: "the comment already says so", status: "left" };
  }

  const objection = await findObjection(options, headSha);

  if (objection !== undefined) {
    return { reason: objection, status: "left" };
  }

  if (existing === undefined) {
    return dryRun
      ? { status: "would-comment", body }
      : {
          comment: await ensureIssueComment(octokit, {
            author: botLogin,
            issueNumber: pullNumber,
            marker: MARKER,
            body,
            owner,
            repo,
          }),
          status: "commented",
        };
  }

  const comment = { id: existing.id };

  if (dryRun) {
    return { status: "would-update", body, comment };
  }

  if (!isCurrent) {
    await octokit.rest.issues.updateComment({
      comment_id: existing.id,
      body,
      owner,
      repo,
    });
  }

  if (existing.isMinimized) {
    await unminimizeIssueComment(octokit, existing.nodeId);
  }

  return { status: "updated", comment };
};

/**
 * Tells the maintainers on the pull request which targets a regeneration could
 * not regenerate, since the declaration that fails is theirs to fix. A pull
 * request gets one such comment, which the bot updates when a regeneration
 * fails again, and minimizes as resolved once one succeeds.
 *
 * It quotes the output of the commands for a private repository too: whoever
 * reads the comment can read the repository, and the commands get no
 * credential. The fetch does for a private one, but Git does not print it.
 */
export const commentOnRegenerationFailure = ({
  result,
  ...options
}: CommentOnRegenerationFailureOptions): Promise<RegenerationCommentResult> => {
  if (result.status === "skipped") {
    return Promise.resolve({ reason: result.reason, status: "left" });
  }

  const { targets } = result;

  // The other targets' output may have been committed, which moved the head.
  const headSha =
    targets.find((target) => target.status === "committed")?.commitSha ??
    result.headSha;

  const failures = targets.filter(
    (target): target is Failure =>
      target.status === "failed" || target.status === "error"
  );

  if (failures.length > 0) {
    return tellMaintainers(
      options,
      commentBody(result.headSha, failures),
      headSha
    );
  }

  const unsettled = targets.find(
    ({ status }) => status === "head-moved" || status === "skipped"
  );

  return unsettled === undefined
    ? resolveRegenerationFailure({ ...options, headSha })
    : Promise.resolve({
        reason: `target ${unsettled.target} is ${unsettled.status}`,
        status: "left",
      });
};

/** The fields of a result to log. */
export const summarizeRegenerationComment = (
  result: RegenerationCommentResult
): LogFields => ({
  body: "body" in result ? result.body : undefined,
  comment: "comment" in result ? result.comment.id : undefined,
  commentCreated:
    result.status === "commented" ? result.comment.created : undefined,
  modelInvoked: false,
  reason: "reason" in result ? result.reason : undefined,
  status: result.status,
});
