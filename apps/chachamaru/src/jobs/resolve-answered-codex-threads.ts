import {
  getRepositoryPermission,
  listReviewThreads,
  resolveReviewThread,
} from "@publira/github";
import type { Octokit, ReviewThread } from "@publira/github";
import {
  findAnsweredCodexThreads,
  isMaintainerPermission,
  listCodexThreadRepliers,
} from "@publira/maintenance-policies";

import { loggableFailure } from "#runtime/log.ts";

export interface ResolveAnsweredCodexThreadsOptions {
  octokit: Octokit;
  owner: string;
  repo: string;
  pullNumber: number;
  /** The login of the pull request's author. */
  author: string | undefined;
  /** Finds the threads without resolving them. */
  dryRun?: boolean;
}

export interface AnsweredCodexThreads {
  /** The URLs of the threads to resolve, unless they could not be read. */
  answered?: string[];
  /** How many of them it resolved, unset in a dry run. */
  resolved?: number;
  /** Why it could not read the threads or resolve all of them. */
  failure?: { error: string; status?: number };
}

const findAnswered = async ({
  octokit,
  owner,
  repo,
  pullNumber,
  author,
}: ResolveAnsweredCodexThreadsOptions): Promise<ReviewThread[]> => {
  const threads = await listReviewThreads(octokit, { owner, pullNumber, repo });

  const permissions = await Promise.all(
    listCodexThreadRepliers(threads, author).map(async (username) => ({
      permission: await getRepositoryPermission(octokit, {
        owner,
        repo,
        username,
      }),
      username,
    }))
  );

  return findAnsweredCodexThreads(threads, {
    maintainers: new Set(
      permissions.flatMap(({ permission, username }) =>
        permission !== undefined && isMaintainerPermission(permission)
          ? [username]
          : []
      )
    ),
    author,
  });
};

/**
 * Resolves Codex's review threads that were answered but left open, as
 * `findAnsweredCodexThreads` tells. It never throws, since the approval it
 * follows stands without it: it stops at the first failure and returns it,
 * and the next approval takes up what is left.
 */
export const resolveAnsweredCodexThreads = async (
  options: ResolveAnsweredCodexThreadsOptions
): Promise<AnsweredCodexThreads> => {
  const result: AnsweredCodexThreads = {};

  try {
    const threads = await findAnswered(options);
    result.answered = threads.flatMap(
      ({ comments: [first] }) => first?.url ?? []
    );

    if (options.dryRun === true) {
      return result;
    }

    result.resolved = 0;

    for (const { id } of threads) {
      // oxlint-disable-next-line no-await-in-loop -- GitHub asks for writes one at a time
      await resolveReviewThread(options.octokit, id);
      result.resolved += 1;
    }
  } catch (error) {
    result.failure = loggableFailure.safeParse(error).data ?? {
      error: "unknown",
    };
  }

  return result;
};
