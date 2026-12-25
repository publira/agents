import type { Octokit } from "@octokit/rest";

/**
 * How a repository squashes a pull request, each `undefined` when GitHub does
 * not show it to the token.
 */
export interface SquashMergeSettings {
  allowed: boolean | undefined;
  /** What the commit's subject is, such as `PR_TITLE`. */
  title: string | undefined;
  /** What the commit's body is, such as `PR_BODY`. */
  message: string | undefined;
}

/** Reads how a repository's squash merges make the commit's message. */
export const getSquashMergeSettings = async (
  octokit: Octokit,
  { owner, repo }: { owner: string; repo: string }
): Promise<SquashMergeSettings> => {
  const { data } = await octokit.rest.repos.get({ owner, repo });

  return {
    allowed: data.allow_squash_merge,
    message: data.squash_merge_commit_message,
    title: data.squash_merge_commit_title,
  };
};
