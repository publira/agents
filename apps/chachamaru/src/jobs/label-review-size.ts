import { setTimeout as sleep } from "node:timers/promises";

import {
  getRepositoryLabelState,
  readOptionalRepositoryFile,
} from "@publira/github";
import type { Octokit, PullRequestLocation } from "@publira/github";
import {
  countSignificantLines,
  findReviewSizeLabelRefusal,
  REVIEW_SIZE_CONFIG_PATH,
  scoreReviewSize,
} from "@publira/maintenance-policies";
import type { ReviewSizeLabel } from "@publira/maintenance-policies";

import type { LogFields } from "#runtime/log.ts";

import { readReviewSizeConfig } from "./review-size-config.ts";

export type LabelReviewSizeResult =
  | { status: "left"; reason: string; score?: number; label?: ReviewSizeLabel }
  | { status: "would-add" | "added"; score: number; label: ReviewSizeLabel };

export interface LabelReviewSizeOptions extends PullRequestLocation {
  octokit: Octokit;
  /** Decides without changing anything. */
  dryRun?: boolean;
  /**
   * Scores a pull request that gets no label too, such as one that carries a
   * label, to tell its score.
   */
  scoreAlways?: boolean;
  /**
   * How long to give the author to set a label of their own, in
   * milliseconds.
   */
  authorLabelDelay?: number;
}

/**
 * `gh pr create --label` opens the pull request first and labels it with a
 * request of its own, so the event of the opening arrives before the label.
 */
const AUTHOR_LABEL_DELAY_MS = 30_000;

const left = (reason: string): LabelReviewSizeResult => ({
  reason,
  status: "left",
});

/**
 * Gives a pull request the `size/*` label that its changes score, unless it
 * carries one, in a repository that declares what its files weigh. No model
 * is asked.
 *
 * The score is `scoreReviewSize`'s, which the review size endpoint answers
 * too, so an author gets the same one before opening the pull request. The
 * labels are read from the API rather than from an event, and again after
 * `authorLabelDelay`, since the author's own label wins. A pull request that
 * the bot labelled carries a label, so a redelivered event is harmless.
 */
export const labelReviewSize = async ({
  octokit,
  owner,
  repo,
  pullNumber,
  dryRun = false,
  scoreAlways = false,
  authorLabelDelay = AUTHOR_LABEL_DELAY_MS,
}: LabelReviewSizeOptions): Promise<LabelReviewSizeResult> => {
  const reading = await readReviewSizeConfig(octokit, { owner, repo });

  if (reading.result === "missing") {
    return left(`the default branch has no ${REVIEW_SIZE_CONFIG_PATH}`);
  }

  // Never scored with a fallback, which would pass for the declared weights.
  if (reading.result === "invalid") {
    return left(reading.reason);
  }

  const { weights } = reading.config;

  const pull = { pull_number: pullNumber, owner, repo };

  const readPullRequest = async () => {
    const { data } = await octokit.rest.pulls.get(pull);

    return {
      changedFiles: data.changed_files,
      refusal: findReviewSizeLabelRefusal({
        draft: data.draft === true,
        labels: data.labels.map(({ name }) => name),
        open: data.state === "open",
      }),
    };
  };

  const { changedFiles, refusal } = await readPullRequest();

  if (refusal !== undefined && !scoreAlways) {
    return left(refusal);
  }

  const [files, gitattributes] = await Promise.all([
    octokit.paginate(octokit.rest.pulls.listFiles, { ...pull, per_page: 100 }),
    readOptionalRepositoryFile(octokit, {
      path: ".gitattributes",
      owner,
      repo,
    }),
  ]);

  if (files.length < changedFiles) {
    return left(
      `GitHub lists only ${files.length} of its ${changedFiles} changed files`
    );
  }

  const { label, score } = scoreReviewSize({
    files: files.map(({ additions, deletions, filename, patch }) => ({
      file: filename,
      // GitHub leaves out the patch of a binary or an oversized file, but
      // counts its lines.
      significantLines:
        patch === undefined
          ? additions + deletions
          : countSignificantLines(patch),
    })),
    gitattributes,
    weights,
  });

  if (refusal !== undefined) {
    return { ...left(refusal), label, score };
  }

  const labelState = await getRepositoryLabelState(octokit, {
    name: label,
    owner,
    repo,
  });

  if (labelState !== "active") {
    return {
      ...left(
        labelState === "missing"
          ? `the repository does not define the ${label} label`
          : `the repository archived the ${label} label`
      ),
      label,
      score,
    };
  }

  await sleep(authorLabelDelay);

  const { refusal: laterRefusal } = await readPullRequest();

  if (laterRefusal !== undefined) {
    return { ...left(laterRefusal), label, score };
  }

  if (dryRun) {
    return { label, score, status: "would-add" };
  }

  await octokit.rest.issues.addLabels({
    issue_number: pullNumber,
    labels: [label],
    owner,
    repo,
  });

  return { label, score, status: "added" };
};

/** The fields of a result to log. */
export const summarizeLabelReviewSizeResult = (
  result: LabelReviewSizeResult
): LogFields => ({
  label: result.label,
  modelInvoked: false,
  reason: "reason" in result ? result.reason : undefined,
  score: result.score,
  status: result.status,
});
