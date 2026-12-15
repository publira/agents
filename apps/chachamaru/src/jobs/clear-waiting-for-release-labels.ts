import {
  ensureIssueComment,
  getLabelAppliedAt,
  getTagCommitDate,
  removeIssueLabel,
} from "@publira/github";
import type { EnsureIssueCommentResult, Octokit } from "@publira/github";
import {
  evaluateWaitingForRelease,
  WAITING_FOR_RELEASE_LABEL,
} from "@publira/maintenance-policies";

import { loggableFailure } from "#runtime/log.ts";
import type { LogFields } from "#runtime/log.ts";

/** Marks the bot's comment that a release ended an Issue's wait. */
export const WAITING_FOR_RELEASE_CLEARED_MARKER =
  "<!-- chachamaru:waiting-for-release-cleared -->";

export interface PublishedRelease {
  /** The tag the release is made from, such as `v1.2.0`. */
  tag: string;
  /** The release's page. */
  url: string;
}

/** The comment that tells an Issue's subscribers its wait is over. */
export const waitingForReleaseClearedComment = ({
  tag,
  url,
}: PublishedRelease): string =>
  `${WAITING_FOR_RELEASE_CLEARED_MARKER}\nThe prerequisite of this Issue shipped in [${tag}](${url}), so it no longer waits for a release.`;

export type WaitingForReleaseIssueResult = {
  issue: number;
  /** When the label was last applied, when an event tells. */
  labeledAt?: string;
} & (
  | {
      status: "left";
      reason: string;
      /** Posted before the label turned out to be gone already. */
      comment?: EnsureIssueCommentResult;
    }
  | { status: "would-clear" }
  | { status: "cleared"; comment: EnsureIssueCommentResult }
  | { status: "failed"; error: string; errorStatus?: number }
);

export interface ClearWaitingForReleaseLabelsResult {
  /** When the tagged commit was made; not read when no Issue waits. */
  taggedAt?: string;
  issues: WaitingForReleaseIssueResult[];
}

export interface ClearWaitingForReleaseLabelsOptions {
  octokit: Octokit;
  owner: string;
  repo: string;
  release: PublishedRelease;
  /** The App's bot login, which comments. */
  author: string;
  /** Decides without changing anything. */
  dryRun?: boolean;
}

/**
 * Takes `waiting-for-release` off the open Issues of a repository that has
 * published a release, as `evaluateWaitingForRelease` decides from when the
 * label was applied and when the tagged commit was made, and comments on each
 * with the release, since taking a label off notifies no one. No model is
 * asked.
 *
 * The comment comes before the label goes, and counts only from when the
 * label was last applied, so a run that stopped between them does not
 * comment twice when the event is redelivered, and an Issue whose label is
 * gone is no longer listed. An Issue that fails is reported, and the others
 * still go on.
 */
export const clearWaitingForReleaseLabels = async ({
  octokit,
  owner,
  repo,
  release,
  author,
  dryRun = false,
}: ClearWaitingForReleaseLabelsOptions): Promise<ClearWaitingForReleaseLabelsResult> => {
  const listed = await octokit.paginate(octokit.rest.issues.listForRepo, {
    labels: WAITING_FOR_RELEASE_LABEL,
    per_page: 100,
    state: "open",
    owner,
    repo,
  });

  // The list includes pull requests, which this label does not mark.
  const issues = listed.filter((issue) => issue.pull_request === undefined);

  if (issues.length === 0) {
    return { issues: [] };
  }

  const taggedAt = await getTagCommitDate(octokit, {
    owner,
    repo,
    tag: release.tag,
  });

  const clear = async (
    issueNumber: number
  ): Promise<WaitingForReleaseIssueResult> => {
    const location = { issueNumber, owner, repo };

    const labeledAt = await getLabelAppliedAt(octokit, {
      ...location,
      name: WAITING_FOR_RELEASE_LABEL,
    });

    const read = {
      issue: issueNumber,
      labeledAt: labeledAt?.toISOString(),
    };

    const verdict = evaluateWaitingForRelease({ labeledAt, taggedAt });

    if (verdict.action === "leave") {
      return { ...read, reason: verdict.reason, status: "left" };
    }

    if (dryRun) {
      return { ...read, status: "would-clear" };
    }

    const comment = await ensureIssueComment(octokit, {
      ...location,
      author,
      body: waitingForReleaseClearedComment(release),
      marker: WAITING_FOR_RELEASE_CLEARED_MARKER,
      since: labeledAt,
    });

    const removed = await removeIssueLabel(octokit, {
      ...location,
      name: WAITING_FOR_RELEASE_LABEL,
    });

    return removed
      ? { ...read, comment, status: "cleared" }
      : {
          ...read,
          comment,
          reason: "the label is already gone",
          status: "left",
        };
  };

  const results: WaitingForReleaseIssueResult[] = [];

  for (const { number } of issues) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- GitHub asks for writes one at a time
      results.push(await clear(number));
    } catch (error) {
      const failure = loggableFailure.safeParse(error).data;

      results.push({
        error: failure?.error ?? String(error),
        errorStatus: failure?.status,
        issue: number,
        status: "failed",
      });
    }
  }

  return { issues: results, taggedAt: taggedAt.toISOString() };
};

/** The fields of an Issue's result to log. */
export const summarizeWaitingForReleaseIssueResult = (
  result: WaitingForReleaseIssueResult
): LogFields => ({
  comment: "comment" in result ? result.comment?.id : undefined,
  commentCreated: "comment" in result ? result.comment?.created : undefined,
  error: "error" in result ? result.error : undefined,
  errorStatus: "errorStatus" in result ? result.errorStatus : undefined,
  issue: result.issue,
  labeledAt: result.labeledAt,
  modelInvoked: false,
  reason: "reason" in result ? result.reason : undefined,
  status: result.status,
});
