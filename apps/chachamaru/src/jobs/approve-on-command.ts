import { dismissReview, getLatestBranchUpdate } from "@publira/github";
import type { Octokit } from "@publira/github";

import type { LogFields } from "#runtime/log.ts";

import { isCodexReviewApproval } from "./approve-on-codex-review.ts";
import {
  describeMove,
  findObjection,
  findRefusal,
  findStandingApproval,
  minimizeOutdatedApprovals,
  readPullRequestState,
  shortSha,
  submitApproval,
  summarizeOutdatedApprovals,
  withdrawalMessage,
} from "./own-approval.ts";
import type { OutdatedApprovals, PullRequestState } from "./own-approval.ts";
import type { AgentAssistedPullRequest } from "./read-agent-assisted-pull-request.ts";
import { receiveCommand } from "./receive-command.ts";
import type { AcknowledgeCommand, CommandComment } from "./receive-command.ts";

const MARKER_START = "<!-- chachamaru:approval-command comment=";

/**
 * What the bot's approval on a command starts with, which tells it from the
 * bot's other reviews and from its approvals on other commands.
 */
export const approvalCommandMarker = (commentId: number): string =>
  `${MARKER_START}${commentId} -->`;

/** Whether a review of the bot is its approval on a command. */
export const isCommandApproval = ({ body }: { body: string }): boolean =>
  body.startsWith(MARKER_START);

export type ApproveOnCommandResult =
  | { status: "skipped"; headSha?: string; reason: string }
  | {
      /**
       * `already-handled`: the bot approved on this very comment before,
       * whatever became of the review. `already-approved`: its approval of the
       * head stands, on another command or as an equivalent update.
       */
      status: "already-handled" | "already-approved";
      headSha: string;
      reviewId: number;
    }
  | { status: "would-approve"; headSha: string }
  | {
      status: "approved";
      headSha: string;
      /** `created` is `false` when a concurrent run submitted it. */
      review: { id: number; created: boolean };
      /** Set once this run submitted the approval, if it still stands. */
      outdatedReviews?: OutdatedApprovals;
    }
  | {
      /** What it approved changed meanwhile, so it dismissed the approval. */
      status: "withdrawn";
      headSha: string;
      reason: string;
      review: { id: number; created: boolean };
    };

export interface ApproveOnCommandOptions {
  octokit: Octokit;
  owner: string;
  repo: string;
  pullNumber: number;
  /** The App's bot login, which a command mentions and which approves. */
  botLogin: string;
  /** The new comment on the pull request. */
  comment: CommandComment;
  acknowledge: AcknowledgeCommand;
  /** Decides without submitting a review. */
  dryRun?: boolean;
  /** Replaced in tests; see `ensureReview`. */
  pendingReviewWait?: number;
}

/**
 * Why the command may not be meant for the head, or `undefined` when the
 * branch was at the head before the comment was written. An event carries no
 * head, and one redelivered after a push would approve commits the maintainer
 * never saw.
 */
const findHeadMismatch = async (
  octokit: Octokit,
  { headBranch, headSha }: AgentAssistedPullRequest,
  commentedAt: Date
): Promise<string | undefined> => {
  if (headBranch === undefined) {
    return "the repository of its branch is deleted";
  }

  const update = await getLatestBranchUpdate(octokit, headBranch);

  if (update?.headSha !== headSha) {
    return `GitHub does not tell when the head ${shortSha(headSha)} was pushed`;
  }

  // Both times are in whole seconds, so equal ones leave the order open.
  return update.at.getTime() < commentedAt.getTime()
    ? undefined
    : `the head ${shortSha(headSha)} was pushed after the comment`;
};

/**
 * Dismisses the approval of a commit when the head moved from it or a reason
 * to ask for changes came up, and returns why. A pull request merged on the
 * approval has nothing to take back.
 */
const withdrawOutdated = async (
  { octokit, owner, repo, pullNumber, botLogin }: ApproveOnCommandOptions,
  state: PullRequestState,
  approval: { reviewId: number; approvedSha: string }
): Promise<string | undefined> => {
  const { reviewId, approvedSha } = approval;

  const reason =
    describeMove(state, approvedSha) ??
    (state.pullRequest.open ? findObjection(state, botLogin) : undefined);

  if (reason !== undefined) {
    await dismissReview(octokit, {
      message: withdrawalMessage(approvedSha, reason),
      owner,
      pullNumber,
      repo,
      reviewId,
    });
  }

  return reason;
};

const reviewBody = (headSha: string, { id, author, url }: CommandComment) =>
  [
    approvalCommandMarker(id),
    `Approved ${headSha} as \`${author.login}\`, who can write to this repository, asked in ${url}.`,
    "Chachamaru did not review the changes. The approval is for this commit only.",
  ].join("\n\n");

/**
 * Approves a pull request because a maintainer said so in a new comment that
 * is nothing but the command; see `receiveCommand`. The maintainer may be
 * its author. No model is asked, and nothing about the changes is checked:
 * GitHub still enforces the required checks and reviews.
 *
 * The approval is for the head the command was written for: the bot refuses
 * when the head was pushed after the comment. It also refuses while the bot
 * asks for changes itself, or would, since an approval would override that
 * request.
 *
 * A comment leads to one approval at most, which carries the comment's ID, so
 * that a redelivery neither repeats it nor brings back one that was dismissed.
 * The pull request is read again right before the approval is submitted, and
 * after it: when the head moved or a reason to ask for changes came up
 * meanwhile, the bot dismisses the approval. A redelivery makes up for that
 * when the run that submitted it failed before it could.
 *
 * Once it submitted an approval that still stands, it minimizes the bot's
 * dismissed approvals before it as outdated; a failure to do so leaves the
 * approval standing.
 */
export const approveOnCommand = async (
  options: ApproveOnCommandOptions
): Promise<ApproveOnCommandResult> => {
  const { octokit, botLogin, comment, dryRun = false } = options;

  const commandRefusal = await receiveCommand("approve", options);

  if (commandRefusal !== undefined) {
    return { reason: commandRefusal, status: "skipped" };
  }

  const state = await readPullRequestState(options);
  const { headSha } = state.pullRequest;
  const marker = approvalCommandMarker(comment.id);

  const handled = state.reviews.find(({ body }) => body.startsWith(marker));

  if (handled !== undefined) {
    const approvedSha = handled.commitId ?? headSha;

    // The run that submitted it may have failed before it checked.
    const reason =
      handled.state === "APPROVED" && !dryRun
        ? await withdrawOutdated(options, state, {
            reviewId: handled.id,
            approvedSha,
          })
        : undefined;

    if (reason !== undefined) {
      return {
        headSha: approvedSha,
        review: { created: false, id: handled.id },
        status: "withdrawn",
        reason,
      };
    }

    return { headSha, reviewId: handled.id, status: "already-handled" };
  }

  const refusal =
    findRefusal(state, botLogin) ??
    (await findHeadMismatch(octokit, state.pullRequest, comment.createdAt));

  if (refusal !== undefined) {
    return { headSha, reason: refusal, status: "skipped" };
  }

  const standing = findStandingApproval(state);

  // One on Codex's code review goes when Codex reports findings later, which
  // must not take what the maintainer asked for along.
  if (standing !== undefined && !isCodexReviewApproval(standing)) {
    return { headSha, reviewId: standing.id, status: "already-approved" };
  }

  if (dryRun) {
    return { headSha, status: "would-approve" };
  }

  const submitted = await submitApproval({
    ...options,
    body: reviewBody(headSha, comment),
    reconsider: async () => {
      const latest = await readPullRequestState(options);

      return describeMove(latest, headSha) ?? findRefusal(latest, botLogin);
    },
    headSha,
    marker,
  });

  if ("refusal" in submitted) {
    return { headSha, reason: submitted.refusal, status: "skipped" };
  }

  const { review } = submitted;

  // Also when a concurrent run submitted it: that run may fail before it
  // checks.
  const after = await readPullRequestState(options);

  const reason = await withdrawOutdated(options, after, {
    approvedSha: headSha,
    reviewId: review.id,
  });

  if (reason !== undefined) {
    return { headSha, reason, review, status: "withdrawn" };
  }

  const outdatedReviews = await minimizeOutdatedApprovals(
    options,
    after,
    review
  );

  return {
    headSha,
    review,
    ...(outdatedReviews !== undefined && { outdatedReviews }),
    status: "approved",
  };
};

/** The fields of a result to log. */
export const summarizeApproveOnCommandResult = (
  result: ApproveOnCommandResult
): LogFields => {
  let review: { id: number; created: boolean } | undefined;

  if ("review" in result) {
    ({ review } = result);
  } else if ("reviewId" in result) {
    review = { created: false, id: result.reviewId };
  }

  return {
    headSha: result.headSha,
    ...summarizeOutdatedApprovals(
      result.status === "approved" ? result.outdatedReviews : undefined
    ),
    modelInvoked: false,
    reason: "reason" in result ? result.reason : undefined,
    review: review?.id,
    reviewCreated: review?.created,
    status: result.status,
  };
};
