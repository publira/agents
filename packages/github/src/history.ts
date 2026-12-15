import type { Octokit } from "@octokit/rest";

import type { BranchLocation } from "./checks.ts";
import type { RepositoryName } from "./repository-name.ts";

export interface BranchCommitAtLocation extends BranchLocation {
  /** The time to read the branch at. */
  at: Date;
}

/**
 * Reads the newest commit on a branch made by a time, by its commit date,
 * which for a pull request GitHub merges is when it merged: what the branch
 * held then. Returns `undefined` when the branch has no commit made by then.
 */
export const getBranchCommitAt = async (
  octokit: Octokit,
  { owner, repo, branch, at }: BranchCommitAtLocation
): Promise<string | undefined> => {
  const { data } = await octokit.rest.repos.listCommits({
    per_page: 1,
    sha: branch,
    until: at.toISOString(),
    owner,
    repo,
  });

  return data[0]?.sha;
};

export interface CommitAncestryLocation extends RepositoryName {
  /** The commit that may contain the other. */
  head: string;
  /** The commit that may be contained. */
  base: string;
}

/** Whether `head` is `base` or one of its descendants. */
export const containsCommit = async (
  octokit: Octokit,
  { owner, repo, head, base }: CommitAncestryLocation
): Promise<boolean> => {
  const { data } = await octokit.rest.repos.compareCommitsWithBasehead({
    basehead: `${base}...${head}`,
    // Only the status is read; the files and commits stay out.
    per_page: 1,
    owner,
    repo,
  });

  return data.status === "ahead" || data.status === "identical";
};
