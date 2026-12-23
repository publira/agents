import { ensureReview } from "@publira/github";
import type { EnsureReviewResult, Octokit } from "@publira/github";
import { evaluateAgentDisclosures } from "@publira/maintenance-policies";

import { readAgentAssistedPullRequest } from "./read-agent-assisted-pull-request.ts";
import type { AgentAssistedPullRequest } from "./read-agent-assisted-pull-request.ts";

// What the jobs share that approve a pull request on somebody else's word: a
// maintainer's command, or Codex's code review.

export interface OwnApprovalOptions {
  octokit: Octokit;
  owner: string;
  repo: string;
  pullNumber: number;
  /** The App's bot login, which approves. */
  botLogin: string;
  /** Replaced in tests; see `ensureReview`. */
  pendingReviewWait?: number;
}

export interface OwnReview {
  id: number;
  body: string;
  commitId: string | null;
  state: string;
}

export interface PullRequestState {
  pullRequest: AgentAssistedPullRequest;
  /** The reviews the bot submitted, oldest first. */
  reviews: OwnReview[];
}

export const shortSha = (sha: string): string => sha.slice(0, 7);

/** Reads the pull request and the bot's reviews of it, but a pending one. */
export const readPullRequestState = async (
  options: OwnApprovalOptions
): Promise<PullRequestState> => {
  const { octokit, owner, repo, pullNumber, botLogin } = options;

  const [pullRequest, reviews] = await Promise.all([
    readAgentAssistedPullRequest(octokit, options),
    octokit.paginate(octokit.rest.pulls.listReviews, {
      per_page: 100,
      pull_number: pullNumber,
      owner,
      repo,
    }),
  ]);

  return {
    pullRequest,
    reviews: reviews
      .filter(
        ({ state, user }) => user?.login === botLogin && state !== "PENDING"
      )
      .map(({ body, commit_id: commitId, id, state }) => ({
        body,
        commitId,
        id,
        state,
      })),
  };
};

/**
 * Why the bot asks for changes on the pull request, or is about to. An
 * approval would take the place of its request, since GitHub counts only the
 * last of the two from one reviewer.
 */
export const findObjection = ({
  pullRequest,
  reviews,
}: PullRequestState): string | undefined => {
  if (reviews.some(({ state }) => state === "CHANGES_REQUESTED")) {
    return "the bot's request for changes is outstanding";
  }

  return evaluateAgentDisclosures(pullRequest).action === "request"
    ? "the Assisted-by trailers of its description differ from those of its commits"
    : undefined;
};

/** Why the bot does not approve the pull request as it is now. */
export const findRefusal = (
  state: PullRequestState,
  botLogin: string
): string | undefined => {
  if (state.pullRequest.author === botLogin) {
    return "the bot opened it, and GitHub refuses an approval by the author";
  }

  // It also leaves one that is closed or a draft, or whose commits GitHub
  // does not list in full.
  const verdict = evaluateAgentDisclosures(state.pullRequest);

  return verdict.action === "leave" ? verdict.reason : findObjection(state);
};

/**
 * The last of the bot's reviews that GitHub counts, which one that only
 * comments is not.
 */
export const findLatestReview = ({
  reviews,
}: PullRequestState): OwnReview | undefined =>
  reviews.findLast(({ state }) => state !== "COMMENTED");

/**
 * The bot's approval of the head, unless a later review of its own, such as a
 * request for changes that was dismissed since, took its place.
 */
export const findStandingApproval = (
  state: PullRequestState
): OwnReview | undefined => {
  const latest = findLatestReview(state);

  return latest?.state === "APPROVED" &&
    latest.commitId === state.pullRequest.headSha
    ? latest
    : undefined;
};

/** Why an approval of a commit is outdated, if the head moved from it. */
export const describeMove = (
  { pullRequest }: PullRequestState,
  approvedSha: string | null
): string | undefined =>
  pullRequest.headSha === approvedSha
    ? undefined
    : `the head moved to ${shortSha(pullRequest.headSha)} meanwhile`;

/** Why the approval was not submitted after all. */
class ApprovalRefusedError extends Error {
  override name = "ApprovalRefusedError";
}

export interface SubmitApprovalOptions extends OwnApprovalOptions {
  /** The commit the approval is for. */
  headSha: string;
  /** What the body starts with, which names what led to the approval. */
  marker: string;
  body: string;
  /**
   * Reads everything again and returns why not to approve after all. No other
   * run of the bot can submit a review between this and the approval.
   */
  reconsider: () => Promise<string | undefined>;
}

/**
 * Submits the bot's approval of a commit, one at most for each marker, or
 * returns why it was refused in the last moment.
 */
export const submitApproval = async ({
  octokit,
  owner,
  repo,
  pullNumber,
  botLogin,
  pendingReviewWait,
  headSha,
  marker,
  body,
  reconsider,
}: SubmitApprovalOptions): Promise<
  { review: EnsureReviewResult } | { refusal: string }
> => {
  try {
    const review = await ensureReview(octokit, {
      commitId: headSha,
      // The bot's request for changes needs the same pending review, so none
      // can be submitted between this and the approval.
      confirm: async () => {
        const reason = await reconsider();

        if (reason !== undefined) {
          throw new ApprovalRefusedError(reason);
        }
      },
      event: "APPROVE",
      once: true,
      reviewer: botLogin,
      body,
      marker,
      owner,
      pendingReviewWait,
      pullNumber,
      repo,
    });

    return { review };
  } catch (error) {
    if (error instanceof ApprovalRefusedError) {
      return { refusal: error.message };
    }

    throw error;
  }
};

/** The message the bot dismisses an approval of its own with. */
export const withdrawalMessage = (
  approvedSha: string | null,
  reason: string
): string =>
  `Chachamaru takes back its approval of ${approvedSha ?? "an unknown commit"}: ${reason}.`;
