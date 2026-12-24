import { setTimeout as sleep } from "node:timers/promises";

import type { Octokit } from "@octokit/rest";
import { z } from "zod";

import { graphqlActor, restLogin } from "./actor.ts";
import type { PullRequestLocation } from "./pull-request-editor.ts";
import { requestFailure } from "./request-error.ts";

export type ReviewEvent = "APPROVE" | "COMMENT" | "REQUEST_CHANGES";

const reviewStates: Record<ReviewEvent, string> = {
  APPROVE: "APPROVED",
  COMMENT: "COMMENTED",
  REQUEST_CHANGES: "CHANGES_REQUESTED",
};

export interface EnsureReviewOptions {
  owner: string;
  repo: string;
  pullNumber: number;
  /** The head commit the review is for. */
  commitId: string;
  event: ReviewEvent;
  body: string;
  /** The login the reviews are submitted under, such as the App's bot login. */
  reviewer: string;
  /**
   * What the body starts with when the review stands for a condition of the
   * pull request rather than for one commit, such as an HTML comment naming
   * the check. Only the reviewer's reviews that start with it then count,
   * whichever commit they are for, and a dismissed one does not: the
   * condition came back after the reviewer cleared it.
   */
  marker?: string;
  /**
   * Whether the marker names one request, such as a comment, that gets one
   * review at most. The review that starts with the marker then counts
   * whatever commit it is for, and a dismissed one too, so that a redelivered
   * request is not answered again.
   */
  once?: boolean;
  /**
   * Called just before the review is submitted, while this run holds the
   * reviewer's only pending review, so that no other run submits one
   * meanwhile. When it throws, nothing is submitted, and the error is passed
   * on.
   */
  confirm?: () => Promise<void>;
  /**
   * How long to leave a pending review of another purpose to the run that
   * created it, in milliseconds, before taking it for a failed run's.
   * Replaced in tests.
   */
  pendingReviewWait?: number;
}

export interface EnsureReviewResult {
  id: number;
  /** `false` when the reviewer had already submitted the review. */
  created: boolean;
}

// A pending review another run submitted or deleted first.
const goneStatuses = new Set([404, 422]);

// A run submits its pending review within a few requests.
const PENDING_REVIEW_WAIT_MS = 5000;

// How often a run tries to create its pending review while the runs of other
// purposes hold theirs.
const MAX_PENDING_ATTEMPTS = 3;

/**
 * Whether a review starts with a marker, an HTML comment, and so has a
 * purpose of its own: it never counts as a review that `ensureReview`
 * submitted without one, whatever its outcome and commit.
 */
export const isMarkedReview = ({ body }: { body: string }): boolean =>
  body.startsWith("<!--");

/**
 * Submits a review of one commit of a pull request, unless the reviewer has
 * already submitted one with the same outcome for that commit. A dismissed
 * review counts too: someone took it back on purpose, and a redelivered event
 * must not submit it again. With a `marker`, the standing review that starts
 * with it is what counts instead, or, with `once`, any review that does. A
 * review that starts with another marker never counts, such as a dismissed
 * request for changes of the same commit.
 *
 * Concurrent runs submit one review between them. GitHub lets a user hold one
 * pending review per pull request, so each run first takes that pending
 * review, creating it or adopting the one another run created, checks again
 * that no review is there, and only then submits it; only one submission of a
 * pending review succeeds. A pending review of another purpose is left to its
 * run for a while, and deleted only once it stays.
 */
export const ensureReview = async (
  octokit: Octokit,
  {
    owner,
    repo,
    pullNumber,
    commitId,
    event,
    body,
    reviewer,
    marker,
    once = false,
    confirm,
    pendingReviewWait = PENDING_REVIEW_WAIT_MS,
  }: EnsureReviewOptions
): Promise<EnsureReviewResult> => {
  const pullRequest = { pull_number: pullNumber, owner, repo };

  const listOwnReviews = async () => {
    const reviews = await octokit.paginate(octokit.rest.pulls.listReviews, {
      ...pullRequest,
      per_page: 100,
    });

    return reviews.filter((review) => review.user?.login === reviewer);
  };

  const hasSamePurpose = (review: { body: string }) =>
    marker === undefined
      ? !isMarkedReview(review)
      : review.body.startsWith(marker);

  const findSubmitted = async () => {
    const reviews = await listOwnReviews();

    return reviews.find((review) => {
      if (!hasSamePurpose(review)) {
        return false;
      }

      if (once) {
        return review.state !== "PENDING";
      }

      return marker === undefined
        ? review.commit_id === commitId &&
            (review.state === reviewStates[event] ||
              review.state === "DISMISSED")
        : review.state === reviewStates[event];
    });
  };

  // Whether a pending review is one this run may submit as its own.
  const isSameReview = (review: { body: string; commit_id: string | null }) =>
    hasSamePurpose(review) &&
    ((marker !== undefined && !once) || review.commit_id === commitId);

  const findPending = async () => {
    const reviews = await listOwnReviews();

    return reviews.find((review) => review.state === "PENDING");
  };

  const deletePending = async (reviewId: number) => {
    try {
      await octokit.rest.pulls.deletePendingReview({
        ...pullRequest,
        review_id: reviewId,
      });
    } catch (error) {
      if (
        !goneStatuses.has(requestFailure.safeParse(error).data?.status ?? 0)
      ) {
        throw error;
      }
    }
  };

  // Finds the pending review once no run of another purpose is about to
  // submit it: one of theirs that is still there after the wait was left by a
  // run that failed.
  const findSettledPending = async (
    seen?: number
  ): ReturnType<typeof findPending> => {
    const pending = await findPending();

    if (
      pending === undefined ||
      pending.id === seen ||
      hasSamePurpose(pending)
    ) {
      return pending;
    }

    await sleep(pendingReviewWait);

    return findSettledPending(pending.id);
  };

  // Creates the reviewer's pending review, or adopts the one a concurrent run
  // created for the same review.
  const takePendingReview = async (
    attempt = 1
  ): Promise<{ id: number; body: string; commit_id: string | null }> => {
    const leftover = await findSettledPending();

    if (leftover !== undefined && isSameReview(leftover)) {
      return leftover;
    }

    // Another pending review was left by a run that failed.
    if (leftover !== undefined) {
      await deletePending(leftover.id);
    }

    try {
      // Without an event, the review stays pending.
      const { data } = await octokit.rest.pulls.createReview({
        ...pullRequest,
        body,
        commit_id: commitId,
      });

      return data;
    } catch (error) {
      // A concurrent run holds the pending review.
      if (requestFailure.safeParse(error).data?.status !== 422) {
        throw error;
      }

      // Submitting another run's review of another commit would put this
      // outcome on that commit. The run may also have submitted the review
      // since.
      const pending = await findPending();

      const other =
        pending === undefined
          ? await findSubmitted()
          : [pending].find(isSameReview);

      if (other !== undefined) {
        return other;
      }

      // A run of another purpose holds the pending review, or held it until
      // now.
      if (
        attempt < MAX_PENDING_ATTEMPTS &&
        (pending === undefined || !hasSamePurpose(pending))
      ) {
        return takePendingReview(attempt + 1);
      }

      throw error;
    }
  };

  const submitted = await findSubmitted();

  if (submitted !== undefined) {
    return { created: false, id: submitted.id };
  }

  const pending = await takePendingReview();

  // A concurrent run may have submitted its review before this one took the
  // pending review.
  const submittedMeanwhile = await findSubmitted();

  if (submittedMeanwhile !== undefined) {
    // Unless the run whose pending review this one adopted submitted it.
    if (submittedMeanwhile.id !== pending.id) {
      await deletePending(pending.id);
    }

    return { created: false, id: submittedMeanwhile.id };
  }

  try {
    await confirm?.();
  } catch (error) {
    await deletePending(pending.id);
    throw error;
  }

  try {
    await octokit.rest.pulls.submitReview({
      ...pullRequest,
      body,
      event,
      review_id: pending.id,
    });
  } catch (error) {
    if (!goneStatuses.has(requestFailure.safeParse(error).data?.status ?? 0)) {
      throw error;
    }

    const submittedByOther = await findSubmitted();

    if (submittedByOther === undefined) {
      throw error;
    }

    return { created: false, id: submittedByOther.id };
  }

  return { created: true, id: pending.id };
};

export interface MarkedReviewsOptions extends PullRequestLocation {
  /** The login the reviews were submitted under. */
  reviewer: string;
  /** What the body of each review starts with; see {@link ensureReview}. */
  marker: string;
}

/**
 * Lists the reviewer's change requests that start with a marker and still
 * stand, oldest first. One blocks the pull request until it is dismissed,
 * whichever commit it is for.
 */
export const listStandingChangeRequests = async (
  octokit: Octokit,
  { owner, repo, pullNumber, reviewer, marker }: MarkedReviewsOptions
): Promise<{ id: number; body: string }[]> => {
  const reviews = await octokit.paginate(octokit.rest.pulls.listReviews, {
    per_page: 100,
    pull_number: pullNumber,
    owner,
    repo,
  });

  return reviews
    .filter(
      ({ body, state, user }) =>
        user?.login === reviewer &&
        state === reviewStates.REQUEST_CHANGES &&
        body.startsWith(marker)
    )
    .map(({ id, body }) => ({ body, id }));
};

/**
 * Dismisses a review, with the reason GitHub shows in the timeline. Returns
 * `false` when someone, or a concurrent run, dismissed it first.
 */
export const dismissReview = async (
  octokit: Octokit,
  {
    owner,
    repo,
    pullNumber,
    reviewId,
    message,
  }: PullRequestLocation & { reviewId: number; message: string }
): Promise<boolean> => {
  const review = { pull_number: pullNumber, review_id: reviewId, owner, repo };

  try {
    await octokit.rest.pulls.dismissReview({ ...review, message });

    return true;
  } catch (error) {
    if (requestFailure.safeParse(error).data?.status !== 422) {
      throw error;
    }

    const { data } = await octokit.rest.pulls.getReview(review);

    if (data.state !== "DISMISSED") {
      throw error;
    }

    return false;
  }
};

export interface ReviewDismissal {
  reviewId: number;
  /** Who dismissed it, or `undefined` once the account is deleted. */
  dismissedBy: string | undefined;
}

// Octokit's types do not tell an issue's events apart by `event`.
const dismissedEvent = z.object({
  actor: z.object({ login: z.string() }).nullable(),
  dismissed_review: z.object({ review_id: z.number() }),
  event: z.literal("review_dismissed"),
});

/**
 * Lists the dismissals of a pull request's reviews, oldest first. A review
 * does not tell who dismissed it; the pull request's events do.
 */
export const listReviewDismissals = async (
  octokit: Octokit,
  { owner, repo, pullNumber }: PullRequestLocation
): Promise<ReviewDismissal[]> => {
  const events = await octokit.paginate(octokit.rest.issues.listEvents, {
    issue_number: pullNumber,
    per_page: 100,
    owner,
    repo,
  });

  return events.flatMap((event) => {
    const { data } = dismissedEvent.safeParse(event);

    return data === undefined
      ? []
      : [
          {
            dismissedBy: data.actor?.login,
            reviewId: data.dismissed_review.review_id,
          },
        ];
  });
};

export interface MinimizeOutdatedReviewsOptions extends PullRequestLocation {
  /**
   * The review the reviewer just submitted. Only its earlier reviews are
   * minimized, so a later review, such as of a newer head, stays as it is.
   */
  reviewId: number;
  /** The login whose reviews are minimized, such as the App's bot login. */
  reviewer: string;
}

const reviewsResponse = z.object({
  repository: z.object({
    pullRequest: z.object({
      reviews: z.object({
        nodes: z.array(
          z.object({
            author: graphqlActor.nullable(),
            body: z.string(),
            fullDatabaseId: z.string().nullable(),
            id: z.string(),
            isMinimized: z.boolean(),
            state: z.string(),
          })
        ),
        pageInfo: z.object({
          endCursor: z.string().nullable(),
          hasNextPage: z.boolean(),
        }),
      }),
    }),
  }),
});

type ReviewNode = z.infer<
  typeof reviewsResponse
>["repository"]["pullRequest"]["reviews"]["nodes"][number];

const listReviewNodes = async (
  octokit: Octokit,
  location: PullRequestLocation,
  after: string | null = null
): Promise<ReviewNode[]> => {
  const { owner, repo, pullNumber } = location;

  const response = await octokit.graphql(
    `query ($owner: String!, $repo: String!, $number: Int!, $after: String) {
      repository(owner: $owner, name: $repo) {
        pullRequest(number: $number) {
          reviews(first: 100, after: $after) {
            nodes {
              id
              fullDatabaseId
              state
              isMinimized
              body
              author { __typename login }
            }
            pageInfo { hasNextPage endCursor }
          }
        }
      }
    }`,
    { number: pullNumber, after, owner, repo }
  );

  const { nodes, pageInfo } =
    reviewsResponse.parse(response).repository.pullRequest.reviews;

  return pageInfo.hasNextPage
    ? [
        ...nodes,
        ...(await listReviewNodes(octokit, location, pageInfo.endCursor)),
      ]
    : nodes;
};

const minimizeReviews = async (
  octokit: Octokit,
  reviews: readonly ReviewNode[],
  classifier: "OUTDATED" | "RESOLVED"
): Promise<void> => {
  for (const { id } of reviews) {
    // oxlint-disable-next-line no-await-in-loop -- GitHub asks for writes one at a time
    await octokit.graphql(
      `mutation ($id: ID!) {
        minimizeComment(input: { subjectId: $id, classifier: ${classifier} }) {
          clientMutationId
        }
      }`,
      { id }
    );
  }
};

/**
 * Minimizes, as outdated, the reviewer's reviews of a pull request submitted
 * before the given one, so that the timeline shows that review in full. A
 * minimized review keeps its state and stays readable when expanded. Reviews
 * already minimized, later ones, those of other users, and change requests
 * that still stand are left as they are: a request that blocks the pull
 * request is dismissed, not hidden. Returns how many it minimized.
 */
export const minimizeOutdatedReviews = async (
  octokit: Octokit,
  options: MinimizeOutdatedReviewsOptions
): Promise<number> => {
  const reviews = await listReviewNodes(octokit, options);

  const outdated = reviews.filter(
    ({ author, fullDatabaseId, isMinimized, state }) =>
      author !== null &&
      restLogin(author) === options.reviewer &&
      state !== "PENDING" &&
      state !== reviewStates.REQUEST_CHANGES &&
      // Review IDs grow with each review a pull request gets.
      fullDatabaseId !== null &&
      BigInt(fullDatabaseId) < BigInt(options.reviewId) &&
      !isMinimized
  );

  await minimizeReviews(octokit, outdated, "OUTDATED");

  return outdated.length;
};

/**
 * Minimizes, as resolved, the reviewer's dismissed reviews of a pull request
 * that start with a marker. GitHub never makes a dismissed review stand again,
 * so none of them blocks the pull request. Reviews already minimized, those
 * without the marker, those of other users, and change requests that still
 * stand are left as they are. Returns how many it minimized.
 */
export const minimizeDismissedReviews = async (
  octokit: Octokit,
  options: MarkedReviewsOptions
): Promise<number> => {
  const reviews = await listReviewNodes(octokit, options);

  const dismissed = reviews.filter(
    ({ author, body, isMinimized, state }) =>
      author !== null &&
      restLogin(author) === options.reviewer &&
      state === "DISMISSED" &&
      body.startsWith(options.marker) &&
      !isMinimized
  );

  await minimizeReviews(octokit, dismissed, "RESOLVED");

  return dismissed.length;
};

export interface MinimizeDismissedApprovalsOptions extends MinimizeOutdatedReviewsOptions {
  /**
   * What the reviewer's requests for changes start with. GitHub does not keep
   * whether a dismissed review approved or requested changes, so this is what
   * tells them apart.
   */
  changeRequestMarker: string;
}

/**
 * Minimizes, as outdated, the reviewer's dismissed approvals of a pull request
 * submitted before the given review, whoever dismissed them. Unlike
 * {@link minimizeOutdatedReviews}, it leaves the approvals that still stand,
 * and the dismissed requests for changes, as they are, and so too the reviews
 * already minimized, later ones, and those of other users. Returns how many it
 * minimized.
 */
export const minimizeDismissedApprovals = async (
  octokit: Octokit,
  options: MinimizeDismissedApprovalsOptions
): Promise<number> => {
  const reviews = await listReviewNodes(octokit, options);

  const dismissed = reviews.filter(
    ({ author, body, fullDatabaseId, isMinimized, state }) =>
      author !== null &&
      restLogin(author) === options.reviewer &&
      state === "DISMISSED" &&
      !body.startsWith(options.changeRequestMarker) &&
      // Review IDs grow with each review a pull request gets.
      fullDatabaseId !== null &&
      BigInt(fullDatabaseId) < BigInt(options.reviewId) &&
      !isMinimized
  );

  await minimizeReviews(octokit, dismissed, "OUTDATED");

  return dismissed.length;
};
