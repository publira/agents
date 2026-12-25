import {
  getSquashMergeSettings,
  readOptionalRepositoryFile,
} from "@publira/github";
import type { Octokit, PullRequestLocation } from "@publira/github";
import {
  composeSquashMessage,
  evaluateSquashCheckScope,
  RENOVATE_LOGIN,
} from "@publira/maintenance-policies";

import { lintCommitMessage } from "./lint-commit-message.ts";
import type { BrokenRule } from "./lint-commit-message.ts";
import type { AgentAssistedPullRequest } from "./read-agent-assisted-pull-request.ts";

/** What commitlint makes of the commit a squash merge would write. */
export type SquashCommitReading =
  /** Nothing to correct: the message passes, or is not held to the rules. */
  | { result: "accepted"; reason: string }
  /** GitHub does not tell whether the message is held to the rules. */
  | { result: "unknown"; reason: string }
  | {
      result: "rejected";
      /** The first line of the message. */
      header: string;
      broken: BrokenRule[];
    };

/**
 * Checks the message of the commit that a squash merge would make of a pull
 * request against `@publira/commitlint-config`, in a repository that depends
 * on the preset and squashes with the title and the description.
 *
 * Renovate's pull requests are left out: the organization's preset writes
 * their titles, nobody can correct them there, and a request for changes would
 * take the place of the bot's approval of the update. The repository is only
 * read for a message that breaks a rule.
 */
export const readSquashCommit = async (
  octokit: Octokit,
  { owner, repo, pullNumber }: PullRequestLocation,
  { author, body, title }: AgentAssistedPullRequest
): Promise<SquashCommitReading> => {
  if (author === RENOVATE_LOGIN) {
    return { reason: "Renovate wrote its title", result: "accepted" };
  }

  const message = composeSquashMessage({ number: pullNumber, body, title });
  const broken = await lintCommitMessage(message);

  if (broken.length === 0) {
    return {
      reason: "its squash commit would pass commitlint",
      result: "accepted",
    };
  }

  const [settings, packageJson] = await Promise.all([
    getSquashMergeSettings(octokit, { owner, repo }),
    // From the default branch, not from what the pull request makes of it.
    readOptionalRepositoryFile(octokit, { path: "package.json", owner, repo }),
  ]);

  const scope = evaluateSquashCheckScope({ packageJson, settings });

  return scope.result === "checked"
    ? { header: message.split("\n", 1)[0] ?? "", result: "rejected", broken }
    : {
        reason: scope.reason,
        result: scope.result === "exempt" ? "accepted" : "unknown",
      };
};
