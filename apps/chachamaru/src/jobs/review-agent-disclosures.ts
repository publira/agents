import {
  dismissReview,
  ensureReview,
  listStandingChangeRequests,
  minimizeDismissedReviews,
} from "@publira/github";
import type { Octokit } from "@publira/github";
import {
  evaluateAgentDisclosures,
  evaluateTrailerTrim,
  formatAgentDisclosure,
  formatBotCommand,
} from "@publira/maintenance-policies";
import type {
  AgentDisclosure,
  AgentDisclosureVerdict,
} from "@publira/maintenance-policies";

import { loggableFailure } from "#runtime/log.ts";
import type { LogFields } from "#runtime/log.ts";
import { codeBlock } from "#sandbox/code-block.ts";

import { readAgentAssistedPullRequest } from "./read-agent-assisted-pull-request.ts";
import type { AgentAssistedPullRequest } from "./read-agent-assisted-pull-request.ts";

/** What the bot's reviews of this check start with, unlike its others. */
export const AGENT_DISCLOSURES_MARKER = "<!-- chachamaru:agent-disclosures -->";

/**
 * How many of the bot's dismissed change requests it minimized as resolved,
 * or why it could not.
 */
export type ResolvedReviews =
  | { minimized: number }
  | { error: string; status?: number };

export type ReviewAgentDisclosuresResult = {
  commits: number;
  headSha: string;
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

export interface ReviewAgentDisclosuresOptions {
  octokit: Octokit;
  owner: string;
  repo: string;
  pullNumber: number;
  /** The pull request as `readAgentAssistedPullRequest` read it. */
  pullRequest: AgentAssistedPullRequest;
  /** The login the bot's reviews are submitted under. */
  reviewer: string;
  /** Decides without changing anything. */
  dryRun?: boolean;
}

type Mismatch = Extract<AgentDisclosureVerdict, { action: "request" }>;

// The values come from commit messages and the body, so they are shown in
// code blocks only, where they are neither markup nor mentions.
const trailers = (disclosures: readonly AgentDisclosure[]) =>
  codeBlock(disclosures.map(formatAgentDisclosure).join("\n"), "text");

const reviewBody = (
  { expected, missing, misplaced, unexpected }: Mismatch,
  // The command that trims the description, when it would.
  trimCommand: string | undefined
) => {
  const discrepancies: [string, AgentDisclosure[]][] = [
    ["Its commits disclose these, but the description does not:", missing],
    [
      "The description names these, but not in the block of trailers that ends it, after a blank line:",
      misplaced,
    ],
    [
      "The description ends with these, but no commit discloses them:",
      unexpected,
    ],
  ];

  return [
    AGENT_DISCLOSURES_MARKER,
    "The `Assisted-by` trailers at the end of this pull request's description differ from those of its commits. The squash commit takes the description as its message, so it would not disclose the agents that assisted.",
    ...discrepancies.flatMap(([text, disclosures]) =>
      disclosures.length === 0 ? [] : [text, trailers(disclosures)]
    ),
    "End the description with these lines, after a blank line and with nothing below them, in place of the `Assisted-by` lines it ends with now:",
    trailers(expected),
    ...(trimCommand === undefined
      ? []
      : [
          "The description already has these lines, with other content below them. To have Chachamaru delete everything below that block of trailers, whatever it is, someone who can write to this repository can comment:",
          codeBlock(trimCommand, "text"),
        ]),
    "Chachamaru dismisses this review once they match.",
  ].join("\n\n");
};

const describeMismatch = ({ missing, misplaced, unexpected }: Mismatch) =>
  Object.entries({ misplaced, missing, unexpected })
    .filter(([, disclosures]) => disclosures.length > 0)
    .map(([kind, disclosures]) => `${disclosures.length} ${kind}`)
    .join(", ");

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

const plan = async (
  pullRequest: AgentAssistedPullRequest,
  { octokit, owner, repo, pullNumber, reviewer }: ReviewAgentDisclosuresOptions
): Promise<Plan> => {
  const verdict = evaluateAgentDisclosures(pullRequest);

  if (verdict.action === "leave") {
    return verdict;
  }

  // GitHub refuses a change request by the pull request's own author.
  if (pullRequest.author === reviewer) {
    return { action: "leave", reason: "the bot opened it" };
  }

  const standing = await listStandingChangeRequests(octokit, {
    marker: AGENT_DISCLOSURES_MARKER,
    owner,
    pullNumber,
    repo,
    reviewer,
  });

  if (verdict.action === "clear") {
    return standing.length === 0
      ? { action: "leave", cleared: true, reason: verdict.reason }
      : {
          action: "dismiss",
          reason: verdict.reason,
          reviews: standing.map(({ id }) => id),
        };
  }

  const body = reviewBody(
    verdict,
    evaluateTrailerTrim(pullRequest).action === "trim"
      ? formatBotCommand("trim-after-trailers", reviewer)
      : undefined
  );

  const reason = describeMismatch(verdict);

  if (standing.length === 0) {
    return { action: "request", body, reason };
  }

  const outdated = standing.filter((review) => !sameText(review.body, body));

  return outdated.length === 0
    ? { action: "leave", reason: "changes are already requested" }
    : {
        action: "update",
        reviews: outdated.map(({ id }) => id),
        body,
        reason,
      };
};

const apply = async (
  next: Exclude<Plan, { action: "leave" }>,
  commitId: string,
  { octokit, owner, repo, pullNumber, reviewer }: ReviewAgentDisclosuresOptions
): Promise<{
  status: "requested" | "updated" | "dismissed";
  reviews: number[];
}> => {
  if (next.action === "request") {
    const { id } = await ensureReview(octokit, {
      body: next.body,
      event: "REQUEST_CHANGES",
      marker: AGENT_DISCLOSURES_MARKER,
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
          message: `No change to the Assisted-by trailers is needed any more: ${next.reason}.`,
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
}: ReviewAgentDisclosuresOptions): Promise<ResolvedReviews> => {
  try {
    return {
      minimized: await minimizeDismissedReviews(octokit, {
        marker: AGENT_DISCLOSURES_MARKER,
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
 * Requests changes on a pull request while the `Assisted-by` trailers that
 * end its body differ from those of its commits, as `evaluateAgentDisclosures`
 * decides, and dismisses that request once they match or no commit discloses
 * an agent. No model is asked, and the body is left to its author; the request
 * names the command of `trimAfterTrailers` when that would correct it. It then
 * minimizes its dismissed requests as resolved; a failure to do so leaves them
 * dismissed, for the next evaluation that passes to minimize.
 *
 * One change request stands at a time: the bot updates it when the difference
 * changes. Only the reviews that start with {@link AGENT_DISCLOSURES_MARKER}
 * are its own to change.
 *
 * The body can change without a new head, and events can arrive late or
 * together, so the job reads the pull request again before each write, and
 * once more after it: a fix made while it submitted a request, whose own
 * event found nothing to dismiss, must not leave the request standing.
 */
export const reviewAgentDisclosures = async (
  options: ReviewAgentDisclosuresOptions
): Promise<ReviewAgentDisclosuresResult> => {
  let { pullRequest } = options;

  const read = () => ({
    commits: pullRequest.commits.length,
    headSha: pullRequest.headSha,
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

  let result: ReviewAgentDisclosuresResult | undefined;
  let resolvedReviews: ResolvedReviews | undefined;

  for (let writes = 0; writes <= MAX_WRITES; writes += 1) {
    // oxlint-disable-next-line no-await-in-loop -- each round depends on the last
    pullRequest = await readAgentAssistedPullRequest(options.octokit, options);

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
export const summarizeReviewAgentDisclosuresResult = (
  result: ReviewAgentDisclosuresResult
): LogFields => {
  const { resolvedReviews } = result;

  const minimizeFailure =
    resolvedReviews !== undefined && "error" in resolvedReviews
      ? resolvedReviews
      : undefined;

  return {
    commits: result.commits,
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
    status: result.status,
  };
};
