import { ensureIssueComment, isMarkedReview } from "@publira/github";
import type { Octokit } from "@publira/github";
import { RENOVATE_LOGIN } from "@publira/maintenance-policies";

import type { LogFields } from "#runtime/log.ts";

import {
  approveEquivalentRenovateUpdate,
  createPrecedentScanCache,
  withPublicDetails,
} from "./approve-equivalent-renovate-update.ts";
import { isCodexReviewApproval } from "./approve-on-codex-review.ts";
import { isCommandApproval } from "./approve-on-command.ts";
import { autoMergeRenovateUpdate } from "./auto-merge-renovate-update.ts";
import { judgeChangeRequestGrounds } from "./change-request-grounds.ts";
import type { ChangeRequestVerdict } from "./change-request-grounds.ts";
import { labelReviewSize } from "./label-review-size.ts";
import { findStandingApproval, readPullRequestState } from "./own-approval.ts";
import type { OwnReview, PullRequestState } from "./own-approval.ts";
import { receiveCommand } from "./receive-command.ts";
import type { AcknowledgeCommand, CommandComment } from "./receive-command.ts";
import { requestChanges } from "./request-changes.ts";
import { formatStatusAnswer, STATUS_MARKER } from "./status-answer.ts";
import type { ApprovalGround, PullRequestStatus } from "./status-answer.ts";

export type AnswerStatusCommandResult =
  | { status: "skipped"; reason: string }
  | {
      status: "would-answer";
      headSha: string;
      /** The comment it would post. */
      answer: string;
    }
  | {
      status: "answered";
      headSha: string;
      /** `created` is `false` when it updated its earlier answer. */
      comment: { id: number; created: boolean };
    };

export interface AnswerStatusCommandOptions {
  octokit: Octokit;
  owner: string;
  repo: string;
  pullNumber: number;
  /** The App's bot login, which a command mentions and which answers. */
  botLogin: string;
  /** The new comment on the pull request. */
  comment: CommandComment;
  acknowledge: AcknowledgeCommand;
  /** Whether auto-merge is on; see `readSettings`. */
  renovateAutoMerge: boolean;
  /** Evaluates without posting the answer. */
  dryRun?: boolean;
  /** Replaced in tests. */
  now?: () => Date;
}

const evaluateRenovate = async (
  options: AnswerStatusCommandOptions,
  { pullRequest: { headSha }, reviews }: PullRequestState
): Promise<PullRequestStatus["renovate"]> => {
  const { octokit, owner, repo, pullNumber, botLogin } = options;

  const evaluation = {
    dryRun: true,
    precedentScanCache: createPrecedentScanCache(),
    reviewer: botLogin,
    headSha,
    octokit,
    owner,
    pullNumber,
    repo,
  };

  const approval = withPublicDetails(
    await approveEquivalentRenovateUpdate(evaluation)
  );

  const autoMerge = await autoMergeRenovateUpdate({
    ...evaluation,
    // Its reason can name a condition of the approval, which is told in
    // public here too.
    approve: () => Promise.resolve(approval),
    enabled: options.renovateAutoMerge,
  });

  // The review the approval job leaves the head alone for.
  const submitted = reviews.find(
    (review) =>
      review.commitId === headSha &&
      !isMarkedReview(review) &&
      (review.state === "APPROVED" || review.state === "DISMISSED")
  );

  return {
    approval,
    autoMerge,
    ...(submitted !== undefined && {
      submitted: submitted.state === "APPROVED" ? "stands" : "dismissed",
    }),
  };
};

// The reason of an invalid file can quote it, unlike the objection.
const explainConfigFiles = (verdict: ChangeRequestVerdict): string =>
  verdict.action === "request" ? verdict.objection : verdict.reason;

const evaluateChangeRequest = async (
  options: AnswerStatusCommandOptions,
  { pullRequest, reviews }: PullRequestState
): Promise<PullRequestStatus["changeRequest"]> => {
  const { botLogin } = options;

  const { status } = await requestChanges({
    ...options,
    dryRun: true,
    pullRequest,
    reviewer: botLogin,
  });

  const verdicts = judgeChangeRequestGrounds(pullRequest, botLogin);

  return {
    grounds: {
      // These reasons count the disclosures and name the broken rules, and
      // quote neither.
      "agent-disclosures": verdicts["agent-disclosures"].reason,
      "config-files": explainConfigFiles(verdicts["config-files"]),
      "squash-commit": verdicts["squash-commit"].reason,
    },
    ownPullRequest: pullRequest.author === botLogin,
    stands: reviews.some(({ state }) => state === "CHANGES_REQUESTED"),
    status,
  };
};

const groundOf = (review: OwnReview): ApprovalGround => {
  if (isCommandApproval(review)) {
    return "command";
  }

  return isCodexReviewApproval(review) ? "codex-review" : "precedent";
};

const findApprovalGrounds = (state: PullRequestState): ApprovalGround[] =>
  findStandingApproval(state) === undefined
    ? []
    : [
        ...new Set(
          state.reviews
            .filter(
              (review) =>
                review.state === "APPROVED" &&
                review.commitId === state.pullRequest.headSha
            )
            .map(groundOf)
        ),
      ];

const evaluate = async (
  options: AnswerStatusCommandOptions
): Promise<PullRequestStatus> => {
  const { octokit, owner, repo, pullNumber, now = () => new Date() } = options;
  const evaluatedAt = now();
  const state = await readPullRequestState(options);
  const { author, headSha } = state.pullRequest;

  const [renovate, changeRequest, reviewSize] = await Promise.all([
    author === RENOVATE_LOGIN ? evaluateRenovate(options, state) : undefined,
    evaluateChangeRequest(options, state),
    labelReviewSize({
      // Waits for no label: the pull request is not a new one.
      authorLabelDelay: 0,
      dryRun: true,
      scoreAlways: true,
      octokit,
      owner,
      pullNumber,
      repo,
    }),
  ]);

  return {
    approvalGrounds: findApprovalGrounds(state),
    changeRequest,
    evaluatedAt,
    headSha,
    ...(renovate !== undefined && { renovate }),
    reviewSize,
  };
};

// How often it evaluates a pull request that is pushed to meanwhile.
const MAX_EVALUATIONS = 3;

/** Evaluates the pull request until its head did not move meanwhile. */
const evaluateHead = async (
  options: AnswerStatusCommandOptions
): Promise<PullRequestStatus> => {
  const { octokit, owner, repo, pullNumber } = options;

  for (let count = 0; count < MAX_EVALUATIONS; count += 1) {
    // oxlint-disable-next-line no-await-in-loop -- each round depends on the last
    const status = await evaluate(options);

    // oxlint-disable-next-line no-await-in-loop -- each round depends on the last
    const { data } = await octokit.rest.pulls.get({
      pull_number: pullNumber,
      owner,
      repo,
    });

    if (data.head.sha === status.headSha) {
      return status;
    }
  }

  throw new Error(
    `The head moved during each of ${MAX_EVALUATIONS} evaluations`
  );
};

/**
 * Tells on a pull request what the bot makes of it, because a maintainer
 * asked in a new comment that gives the command. It evaluates the jobs that
 * decide without a sandbox or a model as in a dry run, so it writes nothing
 * but the answer, whatever the decisions are.
 *
 * A pull request holds one answer, a comment recognized by a hidden marker,
 * which each command updates. The answer is of the pull request as it is now,
 * so a redelivered command only brings it up to date.
 */
export const answerStatusCommand = async (
  options: AnswerStatusCommandOptions
): Promise<AnswerStatusCommandResult> => {
  const {
    octokit,
    owner,
    repo,
    pullNumber,
    botLogin,
    dryRun = false,
  } = options;

  const commandRefusal = await receiveCommand("status", options);

  if (commandRefusal !== undefined) {
    return { reason: commandRefusal, status: "skipped" };
  }

  const status = await evaluateHead(options);
  const { headSha } = status;
  const answer = formatStatusAnswer(status);

  if (dryRun) {
    return { answer, headSha, status: "would-answer" };
  }

  const comment = await ensureIssueComment(octokit, {
    author: botLogin,
    body: answer,
    issueNumber: pullNumber,
    marker: STATUS_MARKER,
    owner,
    repo,
  });

  if (!comment.created) {
    await octokit.rest.issues.updateComment({
      body: answer,
      comment_id: comment.id,
      owner,
      repo,
    });
  }

  return { comment, headSha, status: "answered" };
};

/** The fields of a result to log. */
export const summarizeAnswerStatusCommandResult = (
  result: AnswerStatusCommandResult
): LogFields => ({
  answer: "answer" in result ? result.answer : undefined,
  comment: "comment" in result ? result.comment.id : undefined,
  commentCreated: "comment" in result ? result.comment.created : undefined,
  headSha: "headSha" in result ? result.headSha : undefined,
  modelInvoked: false,
  reason: "reason" in result ? result.reason : undefined,
  status: result.status,
});
