import type { Octokit } from "@octokit/rest";

import type { BranchLocation } from "./checks.ts";
import { requestFailure } from "./request-error.ts";

/**
 * Reads the commit a branch points to, or returns `undefined` when the
 * branch does not exist. An empty repository names a default branch that has
 * no commit yet, and the API answers 404 for it as for any missing branch.
 */
export const getBranchHeadSha = async (
  octokit: Octokit,
  { owner, repo, branch }: BranchLocation
): Promise<string | undefined> => {
  try {
    const { data } = await octokit.rest.repos.getBranch({
      branch,
      owner,
      repo,
    });

    return data.commit.sha;
  } catch (error) {
    if (requestFailure.safeParse(error).data?.status === 404) {
      return undefined;
    }

    throw error;
  }
};

export interface BranchUpdate {
  /** The commit the update moved the branch to. */
  headSha: string;
  /** When GitHub received it, which no commit date tells. */
  at: Date;
}

/**
 * Reads the last update of a branch, such as a push or a force-push, from
 * the repository's activity, or returns `undefined` when it lists none. It
 * needs a token with the Contents permission, or a public repository.
 */
export const getLatestBranchUpdate = async (
  octokit: Octokit,
  { owner, repo, branch }: BranchLocation
): Promise<BranchUpdate | undefined> => {
  const { data } = await octokit.rest.repos.listActivities({
    direction: "desc",
    per_page: 1,
    ref: `refs/heads/${branch}`,
    owner,
    repo,
  });

  const [latest] = data;

  return latest === undefined
    ? undefined
    : { at: new Date(latest.timestamp), headSha: latest.after };
};
