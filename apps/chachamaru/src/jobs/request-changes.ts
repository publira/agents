import {
  dismissReview,
  ensureReview,
  listStandingChangeRequests,
  minimizeDismissedReviews,
} from "@publira/github";
import type { Octokit } from "@publira/github";

import { loggableFailure } from "#runtime/log.ts";
import type { LogFields } from "#runtime/log.ts";

import {
  CHANGE_REQUEST_MARKER,
  formatChangeRequest,
  judgeChangeRequestGrounds,
  readChangeRequest,
} from "./change-request-grounds.ts";
import type {
  ChangeRequestGroundName,
  ChangeRequestVerdict,
} from "./change-request-grounds.ts";
import { readReviewedPullRequest } from "./read-reviewed-pull-request.ts";
import type { ReviewedPullRequest } from "./read-reviewed-pull-request.ts";

/**
 * How many of the bot's dismissed change requests it minimized as resolved,
 * or why it could not.
 */
export type ResolvedReviews =
  | { minimized: number }
  | { error: string; status?: number };

export type RequestChangesResult = {
  commits: number;
  /** The files that configure the bot it read at the head. */
  files: string[];
  headSha: string;
  /** The rules of commitlint that its squash commit would break. */
  rules: string[];
  /** Set once the check passed, except in a dry run. */
  resolvedReviews?: ResolvedReviews;
} & (
  | { status: "left"; reason: string }
  | {
      status:
        | "would-request"
        | "requested"
        | "would-update"
        | "updated"
        | "would-dismiss"
        | "dismissed";
      reason: string;
      /** The change requests it submitted, updated, or dismissed. */
      reviews: number[];
    }
);

export interface RequestChangesOptions {
  octokit: Octokit;
  owner: string;
  repo: string;
  pullNumber: number;
  /** The pull request as `readReviewedPullRequest` read it. */
  pullRequest: ReviewedPullRequest;
  /** The login the bot's reviews are submitted under. */
  reviewer: string;
  /** Decides without changing anything. */
  dryRun?: boolean;
}

// GitHub may store a body with other line endings than it was sent.
const sameText = (a: string, b: string) =>
  a.replaceAll("\r\n", "\n").trim() === b.replaceAll("\r\n", "\n").trim();

type Plan =
  | {
      action: "leave";
      reason: string;
      /** Whether the check passed, with no change request left to dismiss. */
      cleared?: boolean;
    }
  | { action: "request"; reason: string; body: string }
  | { action: "update"; reason: string; body: string; reviews: number[] }
  | { action: "dismiss"; reason: string; reviews: number[] };

const GROUNDS = [
  "agent-disclosures",
  "squash-commit",
  "config-files",
] as const satisfies ChangeRequestGroundName[];

/** The reasons of the grounds with a verdict, each once. */
const describe = (
  verdicts: readonly ChangeRequestVerdict[],
  action: ChangeRequestVerdict["action"]
) =>
  [
    ...new Set(
      verdicts.flatMap((verdict) =>
        verdict.action === action ? [verdict.reason] : []
      )
    ),
  ].join("; ");

const plan = async (
  pullRequest: ReviewedPullRequest,
  { octokit, owner, repo, pullNumber, reviewer }: RequestChangesOptions
): Promise<Plan> => {
  const verdicts = judgeChangeRequestGrounds(pullRequest, reviewer);
  const all = Object.values(verdicts);
  const unknown = describe(all, "leave");

  if (all.every(({ action }) => action === "leave")) {
    return { action: "leave", reason: unknown };
  }

  // GitHub refuses a change request by the pull request's own author.
  if (pullRequest.author === reviewer) {
    return { action: "leave", reason: "the bot opened it" };
  }

  const standing = await listStandingChangeRequests(octokit, {
    marker: CHANGE_REQUEST_MARKER,
    owner,
    pullNumber,
    repo,
    reviewer,
  });

  const earlier = readChangeRequest(standing.at(-1)?.body ?? "");

  // What the review already says stays on a ground that cannot be judged now.
  const sections = Object.fromEntries(
    GROUNDS.flatMap((ground) => {
      const verdict = verdicts[ground];

      const section =
        verdict.action === "request" ? verdict.section : earlier[ground];

      return verdict.action === "clear" || section === undefined
        ? []
        : [[ground, section]];
    })
  );

  if (Object.keys(sections).length === 0) {
    const cleared = describe(all, "clear");

    return standing.length === 0
      ? { action: "leave", cleared: true, reason: unknown || cleared }
      : {
          action: "dismiss",
          reason: cleared,
          reviews: standing.map(({ id }) => id),
        };
  }

  const body = formatChangeRequest(sections);
  const requested = describe(all, "request");

  if (standing.length === 0) {
    return { action: "request", reason: requested, body };
  }

  const outdated = standing.filter((review) => !sameText(review.body, body));

  return outdated.length === 0
    ? {
        action: "leave",
        reason:
          requested === ""
            ? unknown
            : `changes are already requested: ${requested}`,
      }
    : {
        action: "update",
        reason: requested || unknown,
        reviews: outdated.map(({ id }) => id),
        body,
      };
};

const apply = async (
  next: Exclude<Plan, { action: "leave" }>,
  commitId: string,
  { octokit, owner, repo, pullNumber, reviewer }: RequestChangesOptions
): Promise<{
  status: "requested" | "updated" | "dismissed";
  reviews: number[];
}> => {
  if (next.action === "request") {
    const { id } = await ensureReview(octokit, {
      body: next.body,
      event: "REQUEST_CHANGES",
      marker: CHANGE_REQUEST_MARKER,
      commitId,
      owner,
      pullNumber,
      repo,
      reviewer,
    });

    return { reviews: [id], status: "requested" };
  }

  const write = (reviewId: number) =>
    next.action === "update"
      ? octokit.rest.pulls.updateReview({
          body: next.body,
          pull_number: pullNumber,
          review_id: reviewId,
          owner,
          repo,
        })
      : dismissReview(octokit, {
          message: `No change is needed any more: ${next.reason}.`,
          owner,
          pullNumber,
          repo,
          reviewId,
        });

  for (const reviewId of next.reviews) {
    // oxlint-disable-next-line no-await-in-loop -- GitHub asks for writes one at a time
    await write(reviewId);
  }

  return {
    reviews: next.reviews,
    status: next.action === "update" ? "updated" : "dismissed",
  };
};

/**
 * Minimizes the change requests the bot dismissed, now and in earlier runs
 * that failed to minimize them.
 */
const minimizeResolved = async ({
  octokit,
  owner,
  repo,
  pullNumber,
  reviewer,
}: RequestChangesOptions): Promise<ResolvedReviews> => {
  try {
    return {
      minimized: await minimizeDismissedReviews(octokit, {
        marker: CHANGE_REQUEST_MARKER,
        owner,
        pullNumber,
        repo,
        reviewer,
      }),
    };
  } catch (error) {
    // The dismissal stands; the next evaluation tries again.
    return loggableFailure.safeParse(error).data ?? { error: "unknown" };
  }
};

const WOULD = {
  dismiss: "would-dismiss",
  request: "would-request",
  update: "would-update",
} as const;

// A write, and one more after each change made while the bot was writing.
const MAX_WRITES = 3;

/**
 * Requests changes on a pull request for as long as one of the grounds of
 * `judgeChangeRequestGrounds` calls for it: the `Assisted-by` trailers that
 * end its body differ from those of its commits, its title and body would not
 * pass commitlint as the squash commit, or it leaves a file that configures
 * the bot invalid. It dismisses the request once none does. No model is asked,
 * and the pull request is left to its author; the request names the command of
 * `trimAfterTrailers` when that would correct the body. It then minimizes its
 * dismissed requests as resolved; a failure to do so leaves them dismissed,
 * for the next evaluation that passes to minimize.
 *
 * One change request stands at a time, for all grounds together: GitHub counts
 * only the last review of one reviewer, so dismissing the request for one
 * ground could lift another's. Each run writes the whole body from what every
 * ground says at that moment, so runs that overlap settle on the same one, and
 * a ground that is settled only leaves the body while another remains. Only
 * the reviews that start with {@link CHANGE_REQUEST_MARKER} are its own to
 * change.
 *
 * The title and the body can change without a new head, and events can arrive
 * late or together, so the job reads the pull request again before each write,
 * and once more after it: a fix made while it submitted a request, whose own
 * event found nothing to dismiss, must not leave the request standing.
 */
export const requestChanges = async (
  options: RequestChangesOptions
): Promise<RequestChangesResult> => {
  let { pullRequest } = options;

  const read = () => ({
    commits: pullRequest.commits.length,
    files: pullRequest.configFiles.map(({ path }) => path),
    headSha: pullRequest.headSha,
    rules:
      pullRequest.squashCommit.result === "rejected"
        ? pullRequest.squashCommit.broken.map(({ name }) => name)
        : [],
  });

  const first = await plan(pullRequest, options);

  if (first.action === "leave") {
    return {
      ...read(),
      reason: first.reason,
      ...(first.cleared === true &&
        options.dryRun !== true && {
          resolvedReviews: await minimizeResolved(options),
        }),
      status: "left",
    };
  }

  if (options.dryRun === true) {
    return {
      ...read(),
      reason: first.reason,
      reviews: "reviews" in first ? first.reviews : [],
      status: WOULD[first.action],
    };
  }

  let result: RequestChangesResult | undefined;
  let resolvedReviews: ResolvedReviews | undefined;

  for (let writes = 0; writes <= MAX_WRITES; writes += 1) {
    // oxlint-disable-next-line no-await-in-loop -- each round depends on the last
    pullRequest = await readReviewedPullRequest(options.octokit, options);

    // oxlint-disable-next-line no-await-in-loop -- each round depends on the last
    const next = await plan(pullRequest, options);

    if (next.action === "leave") {
      // A concurrent run dismissed the request first, and may have failed to
      // minimize it.
      if (next.cleared === true && resolvedReviews === undefined) {
        // oxlint-disable-next-line no-await-in-loop -- the loop ends here
        resolvedReviews = await minimizeResolved(options);
      }

      return {
        ...(result ?? { ...read(), reason: next.reason, status: "left" }),
        ...(resolvedReviews !== undefined && { resolvedReviews }),
      };
    }

    if (writes < MAX_WRITES) {
      // oxlint-disable-next-line no-await-in-loop -- each round depends on the last
      const applied = await apply(next, pullRequest.headSha, options);
      result = { ...read(), ...applied, reason: next.reason };

      if (applied.status === "dismissed") {
        // oxlint-disable-next-line no-await-in-loop -- each round depends on the last
        resolvedReviews = await minimizeResolved(options);
      }
    }
  }

  throw new Error(
    `The pull request still needed another change after ${MAX_WRITES} writes`
  );
};

/** The fields of a result to log. */
export const summarizeRequestChangesResult = (
  result: RequestChangesResult
): LogFields => {
  const { resolvedReviews } = result;

  const minimizeFailure =
    resolvedReviews !== undefined && "error" in resolvedReviews
      ? resolvedReviews
      : undefined;

  return {
    commits: result.commits,
    files: result.files,
    headSha: result.headSha,
    minimizeError: minimizeFailure?.error,
    minimizeErrorStatus: minimizeFailure?.status,
    minimizedReviews:
      resolvedReviews !== undefined && "minimized" in resolvedReviews
        ? resolvedReviews.minimized
        : undefined,
    modelInvoked: false,
    reason: result.reason,
    reviews: "reviews" in result ? result.reviews.map(String) : undefined,
    rules: result.rules,
    status: result.status,
  };
};
