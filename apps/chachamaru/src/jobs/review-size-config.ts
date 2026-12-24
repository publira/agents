import { readOptionalRepositoryFile } from "@publira/github";
import type { Octokit, RepositoryName } from "@publira/github";
import {
  parseReviewSizeConfig,
  REVIEW_SIZE_CONFIG_PATH,
} from "@publira/maintenance-policies";
import type { ReviewSizeConfigParseResult } from "@publira/maintenance-policies";

export type ReviewSizeConfigReading =
  | ReviewSizeConfigParseResult
  | { result: "missing" };

/**
 * Reads what a repository declares its files to weigh, from its default
 * branch, so that a pull request cannot change its own score. The job and the
 * review size endpoint both read it here.
 */
export const readReviewSizeConfig = async (
  octokit: Octokit,
  { owner, repo }: RepositoryName
): Promise<ReviewSizeConfigReading> => {
  const source = await readOptionalRepositoryFile(octokit, {
    path: REVIEW_SIZE_CONFIG_PATH,
    owner,
    repo,
  });

  return source === undefined
    ? { result: "missing" }
    : parseReviewSizeConfig(source);
};
