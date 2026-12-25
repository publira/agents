import { randomInt } from "node:crypto";

import {
  ensureIssueComment,
  getIssueClaim,
  getIssueClaimDetails,
  listAppRepositories,
  listAssignedIssues,
  listIssueTimeline,
  releaseIssueClaim,
} from "@publira/github";
import type {
  EnsureIssueCommentResult,
  GitHubApp,
  InstallationRepository,
  Octokit,
} from "@publira/github";
import {
  evaluateStaleClaim,
  isIssueClaimed,
  isLongUnchanged,
  RELEASED_ISSUE_STATUS,
  staleClaimAskedComment,
  staleClaimAskedMarker,
  staleClaimReleasedComment,
  staleClaimReleasedMarker,
} from "@publira/maintenance-policies";
import type { StaleClaimVerdict } from "@publira/maintenance-policies";

import { loggableFailure, withFields } from "#runtime/log.ts";
import type { Log, LogFields } from "#runtime/log.ts";

export type ReleaseStaleClaimResult =
  | {
      status: "left";
      reason: string;
      /** Unset for an issue that is gone. */
      idleDays?: number;
      /** Posted before the issue turned out to be active after all. */
      comment?: EnsureIssueCommentResult;
    }
  | {
      status: "would-ask" | "would-release";
      idleDays: number;
      /** The day the issue is released on, in UTC. */
      releaseOn: string;
    }
  | {
      status: "asked" | "released";
      idleDays: number;
      releaseOn: string;
      comment: EnsureIssueCommentResult;
    };

export interface ReleaseStaleClaimOptions {
  octokit: Octokit;
  owner: string;
  repo: string;
  issueNumber: number;
  /** The App's bot login, which comments. */
  author: string;
  now: Date;
  /** Decides without changing anything. */
  dryRun?: boolean;
}

/** An issue's verdict with its assignees, or `undefined` when it is gone. */
const evaluate = async ({
  octokit,
  owner,
  repo,
  issueNumber,
  author,
  now,
}: ReleaseStaleClaimOptions): Promise<
  { assignees: string[]; verdict: StaleClaimVerdict } | undefined
> => {
  const location = { issueNumber, owner, repo };

  const [timeline, details] = await Promise.all([
    listIssueTimeline(octokit, location),
    getIssueClaimDetails(octokit, location),
  ]);

  // Read last: its last update tells of what happened since the other reads.
  const issue = await getIssueClaim(octokit, location);

  return issue === undefined
    ? undefined
    : {
        assignees: issue.assignees,
        verdict: evaluateStaleClaim({
          ...details,
          author,
          issue,
          now,
          timeline,
        }),
      };
};

const GONE: ReleaseStaleClaimResult = {
  reason: "it is deleted or transferred",
  status: "left",
};

/**
 * Asks the assignees of an issue whether they still work on it, or releases
 * it when they did not answer by the day the bot named, as
 * `evaluateStaleClaim` decides. No model is asked.
 *
 * The comment on a release comes first, so that a release that fails is taken
 * up by the next run, which finds the comment and adds no second one. The
 * issue is evaluated again after it, since GitHub cannot make the release
 * conditional on the issue being as it was: whatever happened meanwhile keeps
 * the claim.
 */
export const releaseStaleClaim = async (
  options: ReleaseStaleClaimOptions
): Promise<ReleaseStaleClaimResult> => {
  const { octokit, owner, repo, issueNumber, author, dryRun = false } = options;
  const location = { issueNumber, owner, repo };
  const evaluated = await evaluate(options);

  if (evaluated === undefined) {
    return GONE;
  }

  const { assignees, verdict } = evaluated;
  const { activityAt, idleDays } = verdict;

  if (verdict.action === "leave") {
    return { idleDays, reason: verdict.reason, status: "left" };
  }

  if (verdict.action === "ask") {
    const { releaseOn } = verdict;

    if (dryRun) {
      return { idleDays, releaseOn, status: "would-ask" };
    }

    const comment = await ensureIssueComment(octokit, {
      ...location,
      author,
      body: staleClaimAskedComment({
        activityAt,
        assignees,
        idleDays,
        releaseOn,
      }),
      marker: staleClaimAskedMarker(activityAt),
    });

    return { comment, idleDays, releaseOn, status: "asked" };
  }

  const { request } = verdict;
  const { releaseOn } = request;

  if (dryRun) {
    return { idleDays, releaseOn, status: "would-release" };
  }

  const comment = await ensureIssueComment(octokit, {
    ...location,
    author,
    body: staleClaimReleasedComment({ assignees, request }),
    marker: staleClaimReleasedMarker(request.commentId),
  });

  const again = await evaluate(options);

  if (again === undefined) {
    return { ...GONE, comment };
  }

  if (again.verdict.action !== "release") {
    return {
      comment,
      idleDays: again.verdict.idleDays,
      reason:
        again.verdict.action === "leave"
          ? again.verdict.reason
          : "its assignees have to be asked again",
      status: "left",
    };
  }

  await releaseIssueClaim(octokit, {
    ...location,
    status: RELEASED_ISSUE_STATUS,
  });

  return { comment, idleDays, releaseOn, status: "released" };
};

/** The fields of a result to log. */
export const summarizeReleaseStaleClaimResult = (
  result: ReleaseStaleClaimResult
): LogFields => ({
  comment: "comment" in result ? result.comment?.id : undefined,
  commentCreated: "comment" in result ? result.comment?.created : undefined,
  idleDays: result.idleDays,
  modelInvoked: false,
  reason: "reason" in result ? result.reason : undefined,
  releaseOn: "releaseOn" in result ? result.releaseOn : undefined,
  status: result.status,
});

/** How many issues one run evaluates at most. */
export const STALE_CLAIMS_LIMIT = 25;

// What one evaluation may take, most of it waiting for a slow GitHub.
const EVALUATION_MS = 180_000;

/** Starts a list at a random one, so that each has its turn at being first. */
const rotate = <T>(
  items: readonly T[],
  random: (max: number) => number
): T[] => {
  const start = items.length === 0 ? 0 : random(items.length);

  return [...items.slice(start), ...items.slice(0, start)];
};

export interface ReleaseStaleClaimsEverywhereOptions {
  app: GitHubApp;
  log: Log;
  /**
   * When the function running it is stopped, in milliseconds since the
   * epoch. No evaluation starts that might not end by then.
   */
  deadline: number;
  /** Decides without changing anything. */
  dryRun?: boolean;
  limit?: number;
  now?: () => number;
  /** Returns a whole number below `max`; tests pass their own. */
  random?: (max: number) => number;
  /** Replaced in tests. */
  job?: typeof releaseStaleClaim;
}

/**
 * Runs {@link releaseStaleClaim} on the open issues that somebody claims in
 * every unarchived repository the App is installed on, at most `limit` of
 * them. The ones unchanged for days come first, and then the others, among
 * which a release may be that failed after its comment. It starts at a random
 * one of each, so that issues that are left or fail every time do not keep
 * the others from their turn. A repository or an issue that fails is logged,
 * and the others still run.
 */
export const releaseStaleClaimsEverywhere = async ({
  app,
  log,
  deadline,
  dryRun = false,
  limit = STALE_CLAIMS_LIMIT,
  now = Date.now,
  random = randomInt,
  job = releaseStaleClaim,
}: ReleaseStaleClaimsEverywhereOptions): Promise<void> => {
  const jobLog = withFields(log, { dryRun, job: "release-stale-claims" });

  const logFor = ({ installationId, owner, repo }: InstallationRepository) =>
    withFields(jobLog, { installation: installationId, owner, repo });

  const [author, repositories] = await Promise.all([
    app.getBotLogin(),
    listAppRepositories(app),
  ]);

  const found = await Promise.all(
    repositories
      .filter(({ archived }) => !archived)
      .map(async (repository) => {
        try {
          const issues = await listAssignedIssues(
            await app.getInstallationOctokit(repository.installationId),
            repository
          );

          return issues.filter(isIssueClaimed).map((issue) => ({
            issueNumber: issue.issueNumber,
            longUnchanged: isLongUnchanged(issue, new Date(now())),
            repository,
          }));
        } catch (error) {
          logFor(repository)("error", "Assigned issues not listed", {
            ...loggableFailure.safeParse(error).data,
            modelInvoked: false,
          });

          return [];
        }
      })
  );

  const candidates = found.flat();

  const picked = [
    ...rotate(
      candidates.filter(({ longUnchanged }) => longUnchanged),
      random
    ),
    ...rotate(
      candidates.filter(({ longUnchanged }) => !longUnchanged),
      random
    ),
  ].slice(0, limit);

  let evaluated = 0;

  for (const { issueNumber, repository } of picked) {
    if (now() + EVALUATION_MS > deadline) {
      break;
    }

    const { installationId, owner, repo } = repository;
    const issueLog = withFields(logFor(repository), { issue: issueNumber });

    evaluated += 1;

    try {
      // oxlint-disable-next-line no-await-in-loop -- GitHub asks for writes one at a time
      const result = await job({
        // oxlint-disable-next-line no-await-in-loop -- the App keeps the token of an installation
        octokit: await app.getInstallationOctokit(installationId),
        now: new Date(now()),
        author,
        dryRun,
        issueNumber,
        owner,
        repo,
      });

      issueLog(
        "info",
        "Issue claim evaluated",
        summarizeReleaseStaleClaimResult(result)
      );
    } catch (error) {
      issueLog("error", "Issue claim evaluation failed", {
        ...loggableFailure.safeParse(error).data,
        modelInvoked: false,
      });
    }
  }

  jobLog("info", "Issue claims evaluated", {
    candidates: candidates.length,
    modelInvoked: false,
    evaluated,
  });
};
