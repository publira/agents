import {
  cleanupBackupRef,
  deleteCleanupBranch,
  getBranchCleanupState,
  getCleanupActivity,
  getCleanupRepository,
  hasIssueBranchLink,
  isCleanupTipReachable,
  listAppRepositories,
  listCleanupActivity,
  listCleanupBranchTips,
  parseRepositoryName,
  readBoundedRepositoryFile,
  requestFailure,
} from "@publira/github";
import type {
  BranchCleanupActivity,
  CleanupBranchTip,
  GitHubApp,
  Octokit,
  RepositoryName,
} from "@publira/github";
import {
  BRANCH_CLEANUP_CONFIG_PATH,
  branchCleanupExclusion,
  branchCleanupSkipReason,
  MAX_CONFIG_FILE_BYTES,
  parseBranchCleanupConfig,
} from "@publira/maintenance-policies";
import type { BranchCleanupConfig } from "@publira/maintenance-policies";

import type { Log } from "#runtime/log.ts";
import { withFields } from "#runtime/log.ts";

interface CleanupRunOptions {
  dryRun: boolean;
  log: Log;
  now: number;
  signal: AbortSignal;
}

interface CleanupRepositoryOptions extends CleanupRunOptions, RepositoryName {
  getRepositoryOctokit: GitHubApp["getRepositoryOctokit"];
  octokit: Octokit;
}

interface IssueSource extends RepositoryName {
  octokit: Octokit;
}

interface CandidateOptions extends CleanupRunOptions, RepositoryName {
  octokit: Octokit;
  activity: BranchCleanupActivity;
  branch: CleanupBranchTip;
  config: BranchCleanupConfig;
  defaultBranch: CleanupBranchTip;
  repositoryId: string;
  issueSources: IssueSource[];
}

// Advance the starting position daily so a full function's worth of work does
// not always leave the same repositories or candidates for the next run.
const rotateForDay = <T>(items: readonly T[], now: number) => {
  const start = Math.floor(now / 86_400_000) % items.length;

  return [...items.slice(start), ...items.slice(0, start)];
};

const cleanupCandidate = async ({
  activity,
  branch,
  config,
  defaultBranch,
  dryRun,
  issueSources,
  log,
  now,
  octokit,
  owner,
  repo,
  repositoryId,
  signal,
}: CandidateOptions) => {
  const location = { owner, repo, signal };
  const branchLocation = { ...location, branch: branch.name };

  const skip = (reason: string) =>
    log("info", "Branch kept", { reason, status: "skipped" });

  // Verify recoverability before the final eligibility reads.
  const reachable = await isCleanupTipReachable(octokit, {
    ...location,
    defaultSha: defaultBranch.sha,
    sha: branch.sha,
  });

  // Read sequentially to bound GitHub load and stop at the first link.
  /* oxlint-disable no-await-in-loop */
  for (const source of issueSources) {
    if (
      await hasIssueBranchLink(source.octokit, source, {
        branch: branch.name,
        repositoryId,
        signal,
      })
    ) {
      skip("linked-issue");

      return;
    }
  }

  /* oxlint-enable no-await-in-loop */

  const current = await getBranchCleanupState(octokit, branchLocation);

  if (
    current.id !== repositoryId ||
    current.isArchived ||
    current.defaultBranch?.name !== defaultBranch.name ||
    current.defaultBranch.sha !== defaultBranch.sha
  ) {
    skip("repository-or-default-tip-changed");

    return;
  }

  if (current.sha !== branch.sha) {
    skip("branch-tip-changed");

    return;
  }

  if (current.hasOpenPullRequest) {
    skip("open-pull-request");

    return;
  }

  if (current.deletionRestricted) {
    skip("deletion-restricted-or-unverified");

    return;
  }

  const latest = await getCleanupActivity(octokit, branchLocation);

  const reason = branchCleanupSkipReason({
    config,
    now,
    activity: latest,
    branch: branch.name,
    defaultBranch: current.defaultBranch.name,
    sha: branch.sha,
  });

  if (
    reason !== undefined ||
    latest?.id !== activity.id ||
    latest.at !== activity.at
  ) {
    skip(reason ?? "activity-changed");

    return;
  }

  const backupRef = reachable ? undefined : cleanupBackupRef(activity);
  const writeLog = withFields(log, { backupRef });

  if (dryRun) {
    writeLog("info", "Branch would be deleted", {
      reason: "inactive",
      status: "would-delete",
    });

    return;
  }

  try {
    await deleteCleanupBranch(octokit, {
      backupRef,
      repositoryId,
      signal,
      branch: branch.name,
      sha: branch.sha,
    });
  } catch (error) {
    // A timeout or lost response can leave the transaction's outcome unknown.
    writeLog("warn", "Guarded branch cleanup was not confirmed", {
      httpStatus: requestFailure.safeParse(error).data?.status,
      reason: "guarded-write-unconfirmed",
      status: "failed",
    });

    return;
  }

  writeLog("info", "Branch deleted", { reason: "inactive", status: "deleted" });
};

const repositoryKey = ({ owner, repo }: RepositoryName) =>
  `${owner}/${repo}`.toLowerCase();

const issueSourcesFor = async (
  location: RepositoryName,
  config: BranchCleanupConfig,
  octokit: Octokit,
  getRepositoryOctokit: GitHubApp["getRepositoryOctokit"]
): Promise<IssueSource[]> => {
  const localKey = repositoryKey(location);

  const sources = new Map(
    config.issueRepositories.map((name) => [
      name.toLowerCase(),
      parseRepositoryName(name),
    ])
  );

  sources.delete(localKey);

  const external = await Promise.all(
    [...sources.values()].map(async (source) => ({
      ...source,
      octokit: await getRepositoryOctokit(source),
    }))
  );

  return [{ ...location, octokit }, ...external];
};

export const cleanupInactiveBranches = async ({
  dryRun,
  getRepositoryOctokit,
  log,
  now,
  octokit,
  owner,
  repo,
  signal,
}: CleanupRepositoryOptions): Promise<void> => {
  const location = { owner, repo, signal };
  const repository = await getCleanupRepository(octokit, location);
  const { defaultBranch } = repository;

  if (repository.isArchived || defaultBranch === null) {
    log("info", "Repository skipped", {
      reason: "archived-or-empty",
      status: "skipped",
    });

    return;
  }

  const file = await readBoundedRepositoryFile(octokit, {
    owner,
    repo,
    maxBytes: MAX_CONFIG_FILE_BYTES,
    path: BRANCH_CLEANUP_CONFIG_PATH,
    ref: defaultBranch.sha,
  });

  if (file.result !== "file") {
    log("info", "Repository skipped", {
      reason: `config-${file.result}`,
      status: "skipped",
    });

    return;
  }

  const parsed = parseBranchCleanupConfig(file.source);

  if (parsed.result === "invalid") {
    log("warn", "Repository skipped", {
      reason: "config-invalid",
      status: "skipped",
    });

    return;
  }

  const { config } = parsed;
  const branches = await listCleanupBranchTips(octokit, location);

  const candidates = branches.filter(
    ({ name }) =>
      branchCleanupExclusion({
        config,
        branch: name,
        defaultBranch: defaultBranch.name,
      }) === undefined
  );

  const activityByBranch =
    candidates.length === 0
      ? new Map<string, BranchCleanupActivity>()
      : await listCleanupActivity(octokit, {
          ...location,
          branches: candidates.map(({ name }) => name),
        });

  const issueSources =
    candidates.length === 0
      ? []
      : await issueSourcesFor(
          { owner, repo },
          config,
          octokit,
          getRepositoryOctokit
        );

  // Keep candidate checks and guarded writes sequential within the time budget.
  /* oxlint-disable no-await-in-loop */
  for (const branch of rotateForDay(branches, now)) {
    signal.throwIfAborted();
    const activity = activityByBranch.get(branch.name);

    const branchLog = withFields(log, {
      branch: branch.name,
      lastActivity: activity?.at ?? null,
      sha: branch.sha,
    });

    const reason = branchCleanupSkipReason({
      activity,
      config,
      now,
      branch: branch.name,
      defaultBranch: defaultBranch.name,
      sha: branch.sha,
    });

    if (reason !== undefined || activity === undefined) {
      branchLog("info", "Branch kept", { reason, status: "skipped" });
      continue;
    }

    try {
      await cleanupCandidate({
        activity,
        branch,
        config,
        defaultBranch,
        dryRun,
        issueSources,
        now,
        octokit,
        owner,
        repo,
        signal,
        log: branchLog,
        repositoryId: repository.id,
      });
    } catch (error) {
      branchLog("warn", "Branch kept after an incomplete eligibility check", {
        httpStatus: requestFailure.safeParse(error).data?.status,
        reason: "eligibility-unverified",
        status: "skipped",
      });
    }
  }
  /* oxlint-enable no-await-in-loop */
};

export const cleanupInactiveBranchesEverywhere = async ({
  app,
  dryRun,
  log,
  now,
  signal,
}: CleanupRunOptions & { app: GitHubApp }): Promise<void> => {
  const jobLog = withFields(log, {
    dryRun,
    job: "cleanup-inactive-branches",
    modelInvoked: false,
  });

  const installed = await listAppRepositories(app);
  const repositories = installed.filter(({ archived }) => !archived);

  // Check repositories sequentially to bound GitHub load and elapsed time.
  /* oxlint-disable no-await-in-loop */
  for (const { owner, repo, installationId } of rotateForDay(
    repositories,
    now
  )) {
    if (signal.aborted) {
      jobLog("warn", "Branch cleanup time budget exhausted");
      break;
    }

    const repoLog = withFields(jobLog, {
      installation: installationId,
      owner,
      repo,
    });

    try {
      const octokit = await app.getInstallationOctokit(installationId);
      await cleanupInactiveBranches({
        log: repoLog,
        getRepositoryOctokit: app.getRepositoryOctokit,
        dryRun,
        now,
        octokit,
        owner,
        repo,
        signal,
      });
    } catch (error) {
      repoLog("warn", "Repository cleanup stopped", {
        httpStatus: requestFailure.safeParse(error).data?.status,
        reason: "repository-state-unverified",
        status: "skipped",
      });
    }
  }
  /* oxlint-enable no-await-in-loop */
};
