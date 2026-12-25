import {
  dismissReview,
  listIssueCommentsWithEditors,
  listReviewDismissals,
} from "@publira/github";
import { evaluateCodexReview } from "@publira/maintenance-policies";
import type { CodexReviewVerdict } from "@publira/maintenance-policies";

import type { LogFields } from "#runtime/log.ts";

import {
  describeMove,
  findLatestReview,
  findObjection,
  findRefusal,
  findStandingApproval,
  isDismissedApproval,
  minimizeOutdatedApprovals,
  readPullRequestState,
  submitApproval,
  summarizeOutdatedApprovals,
  withdrawalMessage,
} from "./own-approval.ts";
import type {
  OutdatedApprovals,
  OwnApprovalOptions,
  OwnReview,
  PullRequestState,
} from "./own-approval.ts";
import { resolveAnsweredCodexThreads } from "./resolve-answered-codex-threads.ts";
import type { AnsweredCodexThreads } from "./resolve-answered-codex-threads.ts";

const MARKER_START = "<!-- chachamaru:codex-review-approval ";

/**
 * What the bot's approval on Codex's code review starts with, which tells it
 * from the bot's other reviews. It names the commit and the bot's review it
 * follows, 0 for none. Runs that find the pull request in the same state so
 * submit one approval between them, while the commit can be approved again
 * once a review that took the approval's place, or the bot's own dismissal
 * of it, is settled.
 */
export const codexReviewApprovalMarker = (
  headSha: string,
  previousReviewId = 0
): string => `${MARKER_START}commit=${headSha} after=${previousReviewId} -->`;

/** Whether a review of the bot is its approval on Codex's code review. */
export const isCodexReviewApproval = ({ body }: { body: string }): boolean =>
  body.startsWith(MARKER_START);

export type ApproveOnCodexReviewResult = {
  headSha: string;
  /** The earlier approvals on Codex's code review it dismissed, or would. */
  withdrawn?: { reason: string; reviews: number[] };
} & (
  | { status: "skipped"; reason: string }
  | {
      /** The bot's approval of the head stands, on whatever grounds. */
      status: "already-approved";
      reviewId: number;
    }
  | {
      status: "would-approve";
      /** Codex's comment that the approval relies on. */
      summaryId: number;
      /** Codex's answered threads it would resolve. */
      threads: AnsweredCodexThreads;
    }
  | {
      status: "approved";
      /** `created` is `false` when a concurrent run submitted it. */
      review: { id: number; created: boolean };
      /** Set once this run submitted the approval, if it still stands. */
      outdatedReviews?: OutdatedApprovals;
      summaryId: number;
      /**
       * Codex's answered threads it resolved, left to the run that submitted
       * the approval.
       */
      threads?: AnsweredCodexThreads;
    }
  | {
      /** What it relied on changed meanwhile, so the approval is dismissed. */
      status: "withdrawn";
      reason: string;
      review: { id: number; created: boolean };
      summaryId: number;
    }
);

export interface ApproveOnCodexReviewOptions extends OwnApprovalOptions {
  /** Decides without submitting or dismissing a review, or resolving a thread. */
  dryRun?: boolean;
}

interface CodexReviewState extends PullRequestState {
  codex: CodexReviewVerdict;
}

const readState = async (
  options: ApproveOnCodexReviewOptions
): Promise<CodexReviewState> => {
  const { octokit, owner, repo, pullNumber } = options;

  const [state, comments] = await Promise.all([
    readPullRequestState(options),
    listIssueCommentsWithEditors(octokit, {
      owner,
      repo,
      issueNumber: pullNumber,
    }),
  ]);

  return {
    ...state,
    codex: evaluateCodexReview(comments, state.pullRequest.headSha),
  };
};

/**
 * Dismisses the approvals on Codex's code review that no longer hold: Codex
 * reports findings on the commit by now, the head moved from it, or the bot
 * has a reason to ask for changes. Its approvals on other grounds stay, and a
 * pull request that is merged or closed has nothing to take back. That Codex
 * is reviewing the commit once more, or that its summary cannot be read any
 * more, says nothing against an approval.
 *
 * Returns why, with the state as it is afterwards.
 */
const withdrawOutdated = async (
  options: ApproveOnCodexReviewOptions,
  state: CodexReviewState
): Promise<{
  state: CodexReviewState;
  withdrawn?: { reason: string; reviews: number[] };
}> => {
  const { octokit, owner, repo, pullNumber, dryRun = false } = options;

  const findReason = ({ commitId }: OwnReview): string | undefined =>
    describeMove(state, commitId) ??
    (state.codex.result === "findings"
      ? state.codex.reason
      : findObjection(state, options.botLogin));

  const outdated = state.pullRequest.open
    ? state.reviews.flatMap((review) => {
        const reason =
          review.state === "APPROVED" && isCodexReviewApproval(review)
            ? findReason(review)
            : undefined;

        return reason === undefined ? [] : [{ reason, review }];
      })
    : [];

  const [first] = outdated;

  if (first === undefined) {
    return { state };
  }

  if (!dryRun) {
    for (const { reason, review } of outdated) {
      // oxlint-disable-next-line no-await-in-loop -- GitHub asks for writes one at a time
      await dismissReview(octokit, {
        owner,
        pullNumber,
        repo,
        message: withdrawalMessage(review.commitId, reason),
        reviewId: review.id,
      });
    }
  }

  const ids = new Set(outdated.map(({ review }) => review.id));

  return {
    state: {
      ...state,
      reviews: state.reviews.map((review) =>
        ids.has(review.id) ? { ...review, state: "DISMISSED" } : review
      ),
    },
    withdrawn: { reason: first.reason, reviews: [...ids] },
  };
};

/**
 * Whether anyone but the bot dismissed an approval of the head by the bot, on
 * whatever grounds it was. Nothing but a maintainer's command brings one back
 * then. A dismissal GitHub does not tell about counts as such a one.
 */
const isDismissedDeliberately = async (
  options: ApproveOnCodexReviewOptions,
  { pullRequest, reviews }: CodexReviewState
): Promise<boolean> => {
  const dismissed = reviews.filter(
    (review) =>
      isDismissedApproval(review) && review.commitId === pullRequest.headSha
  );

  if (dismissed.length === 0) {
    return false;
  }

  const dismissals = await listReviewDismissals(options.octokit, options);

  return dismissed.some(
    ({ id }) =>
      dismissals.find(({ reviewId }) => reviewId === id)?.dismissedBy !==
      options.botLogin
  );
};

type Decision =
  | { action: "refuse"; reason: string }
  | { action: "keep"; reviewId: number }
  | { action: "approve"; summary: { id: number; url: string } };

const decide = async (
  options: ApproveOnCodexReviewOptions,
  state: CodexReviewState
): Promise<Decision> => {
  const { codex } = state;

  if (codex.result !== "clean") {
    return { action: "refuse", reason: codex.reason };
  }

  const refusal = findRefusal(state, options.botLogin);

  if (refusal !== undefined) {
    return { action: "refuse", reason: refusal };
  }

  const standing = findStandingApproval(state);

  if (standing !== undefined) {
    return { action: "keep", reviewId: standing.id };
  }

  return (await isDismissedDeliberately(options, state))
    ? {
        action: "refuse",
        reason: "someone dismissed the bot's approval of the head",
      }
    : { action: "approve", summary: codex.summary };
};

const reviewBody = (marker: string, headSha: string, summaryUrl: string) =>
  [
    marker,
    `Approved ${headSha} because Codex completed its code review of this commit without findings, as it reports in ${summaryUrl}.`,
    "Chachamaru read that result by fixed rules and did not review the changes itself, and no maintainer asked for this approval. It is for this commit only, and Chachamaru dismisses it if Codex reports findings on the commit later.",
  ].join("\n\n");

/**
 * Approves a pull request because Codex completed its code review of the head
 * without findings, as `evaluateCodexReview` reads from Codex's summary. No
 * model is asked. The bot refuses for the reasons it refuses a maintainer's
 * command for, such as its own request for changes, and leaves a head that it
 * already approved on any grounds, or whose approval by it someone dismissed.
 *
 * The job reads everything from GitHub rather than from the event that led to
 * it, so late, repeated, and concurrent events all come to the same decision.
 * It can run on any event that may have changed that decision. Each run first
 * dismisses the approvals of this job that no longer hold, which also makes up
 * for a run that failed before it could.
 *
 * Everything is read again right before the approval is submitted, and after
 * it, to dismiss it when what it relied on changed meanwhile. Only once the
 * approval stands after that does the run that submitted it resolve Codex's
 * answered review threads, which would otherwise keep blocking the merge, and
 * then minimize the bot's dismissed approvals before it as outdated. A failure
 * of either leaves the approval standing.
 */
export const approveOnCodexReview = async (
  options: ApproveOnCodexReviewOptions
): Promise<ApproveOnCodexReviewResult> => {
  const { state, withdrawn } = await withdrawOutdated(
    options,
    await readState(options)
  );

  const { headSha } = state.pullRequest;
  const read = { headSha, ...(withdrawn !== undefined && { withdrawn }) };
  const decision = await decide(options, state);

  if (decision.action === "refuse") {
    return { ...read, reason: decision.reason, status: "skipped" };
  }

  if (decision.action === "keep") {
    return {
      ...read,
      reviewId: decision.reviewId,
      status: "already-approved",
    };
  }

  const { summary } = decision;

  if (options.dryRun === true) {
    return {
      ...read,
      status: "would-approve",
      summaryId: summary.id,
      threads: await resolveAnsweredCodexThreads({
        ...options,
        author: state.pullRequest.author,
      }),
    };
  }

  const marker = codexReviewApprovalMarker(
    headSha,
    findLatestReview(state)?.id
  );

  const submitted = await submitApproval({
    ...options,
    body: reviewBody(marker, headSha, summary.url),
    reconsider: async () => {
      const latest = await readState(options);
      const moved = describeMove(latest, headSha);

      if (moved !== undefined) {
        return moved;
      }

      const again = await decide(options, latest);

      if (again.action === "approve") {
        return;
      }

      return again.action === "refuse"
        ? again.reason
        : "the bot approved the head on other grounds meanwhile";
    },
    headSha,
    marker,
  });

  if ("refusal" in submitted) {
    return { ...read, reason: submitted.refusal, status: "skipped" };
  }

  const { review } = submitted;

  // Also when a concurrent run submitted it: that run may fail before it
  // checks.
  const after = await withdrawOutdated(options, await readState(options));
  const result = { ...read, review, summaryId: summary.id };

  const stands = after.state.reviews.some(
    ({ id, state: reviewState }) =>
      id === review.id && reviewState === "APPROVED"
  );

  if (!stands) {
    return {
      ...result,
      reason: after.withdrawn?.reason ?? "it was dismissed meanwhile",
      status: "withdrawn",
    };
  }

  const threads = review.created
    ? await resolveAnsweredCodexThreads({
        ...options,
        author: after.state.pullRequest.author,
      })
    : undefined;

  const outdatedReviews = await minimizeOutdatedApprovals(
    options,
    after.state,
    review
  );

  return {
    ...result,
    ...(outdatedReviews !== undefined && { outdatedReviews }),
    status: "approved",
    ...(threads !== undefined && { threads }),
  };
};

/** The fields of a result to log. */
export const summarizeApproveOnCodexReviewResult = (
  result: ApproveOnCodexReviewResult
): LogFields => {
  let review: { id: number; created: boolean } | undefined;

  if ("review" in result) {
    ({ review } = result);
  } else if ("reviewId" in result) {
    review = { created: false, id: result.reviewId };
  }

  const threads = "threads" in result ? result.threads : undefined;

  return {
    answeredThreads: threads?.answered,
    codexSummary: "summaryId" in result ? result.summaryId : undefined,
    headSha: result.headSha,
    ...summarizeOutdatedApprovals(
      result.status === "approved" ? result.outdatedReviews : undefined
    ),
    modelInvoked: false,
    reason: "reason" in result ? result.reason : undefined,
    resolveError: threads?.failure?.error,
    resolveErrorStatus: threads?.failure?.status,
    resolvedThreads: threads?.resolved,
    review: review?.id,
    reviewCreated: review?.created,
    status: result.status,
    withdrawReason: result.withdrawn?.reason,
    withdrawnReviews: result.withdrawn?.reviews.map(String),
  };
};
