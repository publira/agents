import { createGitHubClient, parseRepositoryName } from "@publira/github";
import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

import { lintFixTargetOf } from "#agent/lib/lint-fix/target.ts";
import { checkReleaseAgeExclusions } from "#jobs/check-release-age-exclusions.ts";
import { getGitHubApp } from "#runtime/github-app.ts";

const checkExclusions = defineTool({
  description:
    "Check which minimumReleaseAgeExclude entries in a repository's pnpm-workspace.yaml are still needed. An entry is expired once every version it pins is older than the workspace's minimumReleaseAge, and waiting while one is not. An entry that pins versions of a name pattern, such as @oxlint/binding-*@1.98.0, stands for the packages pnpm-lock.yaml lists at those versions, and is expired only once all of them are. It is kept when it pins no exact version (unpinned), its package installs from a registry other than the public npm registry (other-registry), or its pattern matches no package in pnpm-lock.yaml (unmatched). A daily schedule opens a pull request that removes expired entries.",
  async execute({ ref, repository }) {
    const name = parseRepositoryName(repository);
    const app = getGitHubApp();

    return checkReleaseAgeExclusions({
      ...name,
      // Without the App, as in a local `eve dev`, only public repositories
      // can be read, anonymously.
      octokit:
        app === undefined
          ? createGitHubClient()
          : await app.getRepositoryOctokit(name),
      ref,
    });
  },
  inputSchema: z.object({
    ref: z
      .string()
      .optional()
      .describe("A branch, tag, or commit. Defaults to the default branch."),
    repository: z
      .string()
      .describe(
        "A repository the GitHub App is installed on, as owner/repo, such as publira/publira."
      ),
  }),
});

// The model that fixes lint findings works without the network, this tool's
// included.
export default defineDynamic((ctx) =>
  lintFixTargetOf(ctx) === undefined ? checkExclusions : null
);
