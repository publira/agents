import type { Octokit } from "@octokit/rest";

import type { RepositoryName } from "./repository-name.ts";

export interface TagLocation extends RepositoryName {
  /** The tag's name, such as `v1.2.0`, without `refs/tags/`. */
  tag: string;
}

// An annotated tag can point to another tag; Git allows any depth, and a
// chain longer than this is not one a release is made from.
const MAX_TAG_DEPTH = 8;

/**
 * Reads when the commit a tag points to was made, as its committer date. An
 * annotated tag is followed to its commit. Fails when the tag does not exist
 * or does not point to a commit.
 */
export const getTagCommitDate = async (
  octokit: Octokit,
  { owner, repo, tag }: TagLocation
): Promise<Date> => {
  const { data: ref } = await octokit.rest.git.getRef({
    ref: `tags/${tag}`,
    owner,
    repo,
  });

  let { type, sha } = ref.object;

  for (let depth = 0; type === "tag" && depth < MAX_TAG_DEPTH; depth += 1) {
    // oxlint-disable-next-line no-await-in-loop -- each step names the next object
    const { data } = await octokit.rest.git.getTag({
      owner,
      repo,
      tag_sha: sha,
    });

    ({ type, sha } = data.object);
  }

  if (type !== "commit") {
    throw new Error(
      `Expected the tag ${tag} of ${owner}/${repo} to point to a commit, got a ${type}`
    );
  }

  const { data: commit } = await octokit.rest.git.getCommit({
    commit_sha: sha,
    owner,
    repo,
  });

  return new Date(commit.committer.date);
};
