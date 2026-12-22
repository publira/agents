import type { Octokit, PullRequestLocation } from "@publira/github";

/** What the jobs on agent-assisted pull requests read of one. */
export interface AgentAssistedPullRequest {
  open: boolean;
  draft: boolean;
  /** The login of its author. */
  author: string | undefined;
  body: string;
  headSha: string;
  /** The names of its labels. */
  labels: string[];
  /** How many commits it has; GitHub lists at most 250 of them. */
  commitCount: number;
  /** Its commits, oldest first, as far as GitHub lists them. */
  commits: { sha: string; message: string }[];
}

/**
 * Reads a pull request and its commits from the API rather than from an
 * event, which is a snapshot of the moment it fired.
 */
export const readAgentAssistedPullRequest = async (
  octokit: Octokit,
  { owner, repo, pullNumber }: PullRequestLocation
): Promise<AgentAssistedPullRequest> => {
  const pull = { pull_number: pullNumber, owner, repo };

  const [{ data }, commits] = await Promise.all([
    octokit.rest.pulls.get(pull),
    octokit.paginate(octokit.rest.pulls.listCommits, {
      ...pull,
      per_page: 100,
    }),
  ]);

  return {
    author: data.user?.login,
    body: data.body ?? "",
    commitCount: data.commits,
    commits: commits.map(({ commit, sha }) => ({
      message: commit.message,
      sha,
    })),
    draft: data.draft === true,
    headSha: data.head.sha,
    labels: data.labels.map(({ name }) => name),
    open: data.state === "open",
  };
};
