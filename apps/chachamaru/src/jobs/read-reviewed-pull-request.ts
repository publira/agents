import { readBoundedRepositoryFile } from "@publira/github";
import type { Octokit, PullRequestLocation } from "@publira/github";
import {
  isConfigFilePath,
  MAX_CONFIG_FILE_BYTES,
} from "@publira/maintenance-policies";
import type { ConfigFileReading } from "@publira/maintenance-policies";

import { readAgentAssistedPullRequest } from "./read-agent-assisted-pull-request.ts";
import type { AgentAssistedPullRequest } from "./read-agent-assisted-pull-request.ts";
import { readSquashCommit } from "./read-squash-commit.ts";
import type { SquashCommitReading } from "./read-squash-commit.ts";

/**
 * What the bot reads of a pull request to decide whether to request changes,
 * and so whether it may approve.
 */
export interface ReviewedPullRequest extends AgentAssistedPullRequest {
  /** The files it changes and does not delete, as far as GitHub lists them. */
  files: string[];
  /** How many of its changed files GitHub lists, the deleted ones included. */
  listedFileCount: number;
  /** Those of `files` that configure the bot, as they are at the head. */
  configFiles: ConfigFileReading[];
  /** What commitlint makes of the commit a squash merge would write. */
  squashCommit: SquashCommitReading;
}

/**
 * Reads a pull request, its commits, the bot's own files it changes, and what
 * a squash merge would make of it.
 */
export const readReviewedPullRequest = async (
  octokit: Octokit,
  location: PullRequestLocation
): Promise<ReviewedPullRequest> => {
  const { owner, repo, pullNumber } = location;

  const [pullRequest, listed] = await Promise.all([
    readAgentAssistedPullRequest(octokit, location),
    octokit.paginate(octokit.rest.pulls.listFiles, {
      per_page: 100,
      pull_number: pullNumber,
      owner,
      repo,
    }),
  ]);

  const files = listed
    .filter(({ status }) => status !== "removed")
    .map(({ filename }) => filename);

  const [squashCommit, configFiles] = await Promise.all([
    readSquashCommit(octokit, location, pullRequest),
    Promise.all(
      files
        .filter(isConfigFilePath)
        .map(async (path): Promise<ConfigFileReading> => ({
          // The repository a pull request is opened against also holds the
          // commits of a fork's.
          ...(await readBoundedRepositoryFile(octokit, {
            maxBytes: MAX_CONFIG_FILE_BYTES,
            ref: pullRequest.headSha,
            owner,
            path,
            repo,
          })),
          path,
        }))
    ),
  ]);

  return {
    ...pullRequest,
    configFiles,
    files,
    listedFileCount: listed.length,
    squashCommit,
  };
};
