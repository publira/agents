import {
  createRepositoryReadToken,
  listAppRepositories,
} from "@publira/github";
import type { GitHubApp, Octokit } from "@publira/github";
import { isRenovate } from "@publira/maintenance-policies";

import type { LintFindingsFixer } from "#ai/lint-findings-fixer.ts";
import { loggableFailure, withFields } from "#runtime/log.ts";
import type { Log } from "#runtime/log.ts";
import type { Settings } from "#runtime/settings.ts";
import type { SandboxRunner } from "#sandbox/runner.ts";

import { applyLintFixes, summarizeLintFixResult } from "./apply-lint-fixes.ts";
import type { ApplyLintFixesResult } from "./apply-lint-fixes.ts";
import {
  approveEquivalentRenovateUpdate,
  createPrecedentScanCache,
  summarizeApprovalResult,
} from "./approve-equivalent-renovate-update.ts";
import type { PrecedentScanCache } from "./approve-equivalent-renovate-update.ts";
import {
  autoMergeRenovateUpdate,
  summarizeAutoMergeResult,
} from "./auto-merge-renovate-update.ts";
import {
  askReleaseAgeExemption,
  minimizeOutdatedReleaseAgeQuestions,
  summarizeReleaseAgeExemptionResult,
} from "./exempt-release-age-violations.ts";
import type { AskReleaseAgeExemptionResult } from "./exempt-release-age-violations.ts";
import {
  regenerateGeneratedOutput,
  regenerationMovesHead,
  summarizeRegenerationResult,
} from "./regenerate-generated-output.ts";
import {
  summarizeLockFileSyncResult,
  syncDevContainerLockFile,
} from "./sync-devcontainer-lock-file.ts";
import type { SyncDevContainerLockFileResult } from "./sync-devcontainer-lock-file.ts";

export interface RenovateUpdateJobs {
  minimizeOutdatedQuestions: typeof minimizeOutdatedReleaseAgeQuestions;
  syncLockFile: typeof syncDevContainerLockFile;
  regenerate: typeof regenerateGeneratedOutput;
  approve: typeof approveEquivalentRenovateUpdate;
  autoMerge: typeof autoMergeRenovateUpdate;
}

// The outcomes after which the head the evaluation read is not the one to
// decide on: the bot's lock file commit moves it, or would in a dry run, or it
// moved already. The push is delivered as `synchronize` and evaluated then.
const DEFERRING_SYNC_STATUSES = new Set<
  SyncDevContainerLockFileResult["status"]
>(["committed", "head-moved", "would-commit"]);

// The same for the bot's commit of automatic lint fixes.
const DEFERRING_LINT_FIX_STATUSES = new Set<ApplyLintFixesResult["status"]>([
  "committed",
  "head-moved",
  "would-commit",
]);

// The same for the bot's commit of the release age exemptions.
const DEFERRING_EXEMPTION_STATUSES = new Set<
  AskReleaseAgeExemptionResult["status"]
>(["committed", "head-moved", "would-commit"]);

/**
 * What a job runs a repository's own commands with, such as its generators
 * or its lint tools.
 */
export interface RepositorySandbox {
  sandbox: SandboxRunner;
  /** Creates a token that can only read the repository; see the jobs. */
  createReadToken: () => Promise<string>;
}

/** The settings that decide what the evaluation may do; see `readSettings`. */
export type RenovateUpdateSettings = Pick<
  Settings,
  "dryRun" | "renovateAutoMerge"
>;

export interface EvaluateRenovateUpdateOptions {
  octokit: Octokit;
  owner: string;
  repo: string;
  pullNumber: number;
  /** The App's bot login, which approves and merges. */
  reviewer: string;
  settings: RenovateUpdateSettings;
  log: Log;
  /**
   * Runs the repository's generators when the pull request calls for it.
   * Without it, the evaluation leaves the output as it is: one that the head
   * did not change, such as a check's completion, has no new output to
   * regenerate, and the push's evaluation already did.
   */
  regeneration?: RepositorySandbox;
  precedentScanCache?: PrecedentScanCache;
  /** Replaced in tests. */
  jobs?: Partial<RenovateUpdateJobs>;
}

interface RegenerateOptions {
  octokit: Octokit;
  owner: string;
  repo: string;
  pullNumber: number;
  reviewer: string;
  dryRun: boolean;
  log: Log;
  regeneration: RepositorySandbox;
  regenerate: typeof regenerateGeneratedOutput;
}

/**
 * Regenerates a pull request's generated output and logs the outcome of
 * each target, or the failure. Tells whether approval and auto-merge wait
 * for the push of the bot's commit.
 */
const regenerateAndLog = async ({
  octokit,
  owner,
  repo,
  pullNumber,
  reviewer,
  dryRun,
  log,
  regeneration,
  regenerate,
}: RegenerateOptions): Promise<boolean> => {
  const regenerationLog = withFields(log, {
    job: "regenerate-generated-output",
    pullRequest: pullNumber,
    dryRun,
    owner,
    repo,
  });

  try {
    const result = await regenerate({
      ...regeneration,
      botLogin: reviewer,
      dryRun,
      octokit,
      owner,
      pullNumber,
      repo,
    });

    const deferred = regenerationMovesHead(result);

    for (const summary of summarizeRegenerationResult(result)) {
      if (summary.status === "error") {
        // The target's output stays as it is, like a regeneration that threw.
        regenerationLog("error", "Generated output regeneration failed", {
          ...summary,
          evaluationDeferred: deferred,
        });
      } else {
        regenerationLog(
          summary.status === "failed" ? "warn" : "info",
          "Generated output regeneration evaluated",
          { ...summary, evaluationDeferred: deferred }
        );
      }
    }

    return deferred;
  } catch (error) {
    // The output stays as it is; the repository's CI tells whether it is
    // stale, and approval waits for CI.
    regenerationLog(
      "error",
      "Generated output regeneration failed",
      loggableFailure.safeParse(error).data
    );

    return false;
  }
};

export interface FixLintOptions {
  octokit: Octokit;
  owner: string;
  repo: string;
  pullNumber: number;
  /** The App's bot login, which authors the commit. */
  reviewer: string;
  dryRun: boolean;
  log: Log;
  lintFix: RepositorySandbox;
  /** Fixes the findings the automatic fix leaves; see `applyLintFixes`. */
  fixer?: LintFindingsFixer;
  /** Replaced in tests. */
  fix?: typeof applyLintFixes;
  /** Replaced in tests. */
  exempt?: typeof askReleaseAgeExemption;
}

/**
 * Asks whether to exempt the versions that pnpm refused for
 * `minimumReleaseAge` on a head whose install failed, or commits the entries
 * a maintainer already approved, and logs the outcome or the failure. Tells
 * whether the head moves, or would in a dry run.
 */
const askExemptionAndLog = async (
  { octokit, owner, repo, pullNumber, reviewer, dryRun, log }: FixLintOptions,
  {
    headSha,
    reading,
    exempt,
  }: Pick<
    Parameters<typeof askReleaseAgeExemption>[0],
    "headSha" | "reading"
  > & {
    exempt: typeof askReleaseAgeExemption;
  }
): Promise<boolean> => {
  const exemptionLog = withFields(log, {
    job: "exempt-release-age-violations",
    pullRequest: pullNumber,
    dryRun,
    owner,
    repo,
  });

  try {
    const result = await exempt({
      botLogin: reviewer,
      dryRun,
      headSha,
      octokit,
      owner,
      pullNumber,
      reading,
      repo,
    });

    const deferred = DEFERRING_EXEMPTION_STATUSES.has(result.status);
    exemptionLog(
      result.status === "refused" ? "warn" : "info",
      "Release age exemption evaluated",
      {
        ...summarizeReleaseAgeExemptionResult(result),
        evaluationDeferred: deferred,
      }
    );

    return deferred;
  } catch (error) {
    // The install keeps failing until a maintainer acts or the window ends.
    exemptionLog("error", "Release age exemption failed", {
      ...loggableFailure.safeParse(error).data,
      modelInvoked: false,
    });

    return false;
  }
};

/**
 * Applies the automatic lint fixes to a Renovate pull request whose checks
 * failed, and logs the outcome or the failure. When pnpm refused to install
 * the head for `minimumReleaseAge`, it asks whether to exempt the versions
 * instead. Tells whether the head moves, or would in a dry run, so approval
 * and auto-merge wait for the push of the bot's commit.
 */
export const fixLintAndLog = async (
  options: FixLintOptions
): Promise<boolean> => {
  const {
    octokit,
    owner,
    repo,
    pullNumber,
    reviewer,
    dryRun,
    log,
    lintFix,
    fixer,
    fix = applyLintFixes,
    exempt = askReleaseAgeExemption,
  } = options;

  const lintFixLog = withFields(log, {
    job: "apply-lint-fixes",
    pullRequest: pullNumber,
    dryRun,
    owner,
    repo,
  });

  try {
    const result = await fix({
      ...lintFix,
      botLogin: reviewer,
      dryRun,
      fixer,
      octokit,
      owner,
      pullNumber,
      repo,
    });

    const deferred = DEFERRING_LINT_FIX_STATUSES.has(result.status);
    lintFixLog(
      result.status === "failed" || result.status === "refused"
        ? "warn"
        : "info",
      "Lint fix evaluated",
      { ...summarizeLintFixResult(result), evaluationDeferred: deferred }
    );

    return result.status === "failed" && result.releaseAge !== undefined
      ? askExemptionAndLog(options, {
          exempt,
          headSha: result.headSha,
          reading: result.releaseAge,
        })
      : deferred;
  } catch (error) {
    // The files stay as they are, and CI keeps rejecting them.
    lintFixLog(
      "error",
      "Lint fix failed",
      loggableFailure.safeParse(error).data
    );

    return false;
  }
};

/**
 * Evaluates one Renovate pull request: minimizes the bot's questions about
 * release age exemptions that no longer ask for anything, syncs the Dev Container lock files
 * with the Features it bumps, regenerates the output of the generators it
 * updates, approves it when it is the same update a maintainer approved
 * elsewhere, then has it auto-merged when that is on and allowed. A head that
 * the bot commits to, or would in a dry run, is neither approved nor merged:
 * the commit's push is evaluated instead. The
 * auto-merge runs even when the approval did not, or auto-merge is off, to
 * take back a decision a new head made stale. In a dry run, each only logs
 * what it would do. Each logs its outcome and failure, and none throws.
 */
export const evaluateRenovateUpdate = async ({
  octokit,
  owner,
  repo,
  pullNumber,
  reviewer,
  settings: { dryRun, renovateAutoMerge },
  log,
  regeneration,
  precedentScanCache,
  jobs: {
    minimizeOutdatedQuestions = minimizeOutdatedReleaseAgeQuestions,
    syncLockFile = syncDevContainerLockFile,
    regenerate = regenerateGeneratedOutput,
    approve = approveEquivalentRenovateUpdate,
    autoMerge = autoMergeRenovateUpdate,
  } = {},
}: EvaluateRenovateUpdateOptions): Promise<void> => {
  const fields = { dryRun, owner, repo, pullRequest: pullNumber };

  const location = {
    dryRun,
    octokit,
    owner,
    precedentScanCache,
    pullNumber,
    repo,
  };

  const exemptionLog = withFields(log, {
    ...fields,
    job: "exempt-release-age-violations",
  });

  try {
    // Minimizing is a write.
    const minimized = dryRun
      ? 0
      : await minimizeOutdatedQuestions({
          botLogin: reviewer,
          octokit,
          owner,
          pullNumber,
          repo,
        });

    // Only a change is worth a line: most pull requests have no question.
    if (minimized > 0) {
      exemptionLog("info", "Outdated release age questions minimized", {
        minimizedComments: minimized,
        modelInvoked: false,
      });
    }
  } catch (error) {
    // The questions only stay expanded.
    exemptionLog("warn", "Outdated release age questions not minimized", {
      ...loggableFailure.safeParse(error).data,
      modelInvoked: false,
    });
  }

  const syncLog = withFields(log, {
    ...fields,
    job: "sync-devcontainer-lock-file",
  });

  try {
    const result = await syncLockFile({
      dryRun,
      octokit,
      owner,
      pullNumber,
      repo,
    });

    const deferred = DEFERRING_SYNC_STATUSES.has(result.status);
    syncLog("info", "Dev Container lock file sync evaluated", {
      ...summarizeLockFileSyncResult(result),
      evaluationDeferred: deferred,
    });

    if (deferred) {
      return;
    }
  } catch (error) {
    // The lock files stay as they are; approval decides on the head as it is.
    syncLog(
      "error",
      "Dev Container lock file sync failed",
      loggableFailure.safeParse(error).data
    );
  }

  if (
    regeneration !== undefined &&
    (await regenerateAndLog({
      dryRun,
      log,
      octokit,
      owner,
      pullNumber,
      regenerate,
      regeneration,
      repo,
      reviewer,
    }))
  ) {
    return;
  }

  const approvalLog = withFields(log, {
    ...fields,
    job: "approve-equivalent-renovate-update",
  });

  try {
    const result = await approve({ ...location, reviewer });
    const summary = summarizeApprovalResult(result);
    // A failure to minimize the earlier reviews leaves the approval standing.
    approvalLog(
      summary.minimizeError === undefined ? "info" : "warn",
      "Renovate update evaluated",
      summary
    );
  } catch (error) {
    approvalLog(
      "error",
      "Renovate update approval failed",
      loggableFailure.safeParse(error).data
    );
  }

  const autoMergeLog = withFields(log, {
    ...fields,
    job: "auto-merge-renovate-update",
  });

  try {
    const result = await autoMerge({
      ...location,
      enabled: renovateAutoMerge,
      reviewer,
    });

    // Every outcome, `disabled` included, so the logs tell why a pull
    // request was not merged.
    autoMergeLog(
      result.status === "refused" ? "warn" : "info",
      "Renovate update auto-merge evaluated",
      summarizeAutoMergeResult(result)
    );
  } catch (error) {
    autoMergeLog(
      "error",
      "Renovate update auto-merge failed",
      loggableFailure.safeParse(error).data
    );
  }
};

export interface EvaluateRenovateUpdatesEverywhereOptions {
  app: GitHubApp;
  log: Log;
  settings: RenovateUpdateSettings;
  /** Only the pull requests from this branch, such as after a precedent merged. */
  headRef?: string;
  /**
   * Regenerates generated output and applies the automatic lint fixes in
   * this sandbox; see `regeneration`.
   */
  sandbox?: SandboxRunner;
  /**
   * Fixes the findings the automatic lint fixes leave, in the sandbox; see
   * `applyLintFixes`.
   */
  fixer?: LintFindingsFixer;
  /** Replaced in tests. */
  evaluate?: typeof evaluateRenovateUpdate;
  /** Replaced in tests. */
  regenerate?: typeof regenerateGeneratedOutput;
  /** Replaced in tests. */
  fixLint?: typeof applyLintFixes;
}

/**
 * How many pull requests of one repository the sweep runs a sandbox for at
 * once. A regeneration's sandbox and a lint fix's can each live up to 690
 * seconds, of the 800 the function running the sweep has, so one after
 * another, a slow one would leave the next too little time, every hour
 * again. A sandbox that would no longer stop within the function is not
 * started at all (`limitSandboxesToDeadline`).
 */
export const SWEEP_SANDBOX_CONCURRENCY = 4;

// Runs a task for each item, at most `limit` at once.
const forEachConcurrently = async <T>(
  items: readonly T[],
  limit: number,
  task: (item: T) => Promise<void>
) => {
  const queue = [...items];
  await Promise.all(
    Array.from({ length: Math.min(limit, queue.length) }, async () => {
      for (let item = queue.shift(); item !== undefined; item = queue.shift()) {
        // oxlint-disable-next-line no-await-in-loop -- one per worker at a time
        await task(item);
      }
    })
  );
};

/**
 * Runs {@link evaluateRenovateUpdate} on every open Renovate pull request in
 * the unarchived repositories the App is installed on. A repository that
 * fails is logged, and the others still run.
 *
 * With a sandbox, it first regenerates the generated output of a
 * repository's pull requests, a few at a time, and applies the automatic lint
 * fixes to those whose checks failed, then evaluates the rest one at a time;
 * a pull request whose head either moves, or would in a dry run, is left to
 * the push's evaluation. Pass a sandbox limited to the function's deadline:
 * the jobs leave a pull request whose sandbox it refuses to a later run.
 */
export const evaluateRenovateUpdatesEverywhere = async ({
  app,
  log,
  settings,
  headRef,
  sandbox,
  fixer,
  evaluate = evaluateRenovateUpdate,
  regenerate = regenerateGeneratedOutput,
  fixLint = applyLintFixes,
}: EvaluateRenovateUpdatesEverywhereOptions): Promise<void> => {
  const [repositories, reviewer] = await Promise.all([
    listAppRepositories(app),
    app.getBotLogin(),
  ]);

  const precedentScanCache = createPrecedentScanCache();

  await Promise.all(
    repositories
      .filter(({ archived }) => !archived)
      .map(async ({ installationId, owner, repo }) => {
        const repositoryLog = withFields(log, {
          installation: installationId,
        });

        try {
          const octokit = await app.getInstallationOctokit(installationId);

          const pulls = await octokit.paginate(octokit.rest.pulls.list, {
            head: headRef === undefined ? undefined : `${owner}:${headRef}`,
            per_page: 100,
            state: "open",
            owner,
            repo,
          });

          const renovatePulls = pulls
            .filter(({ user }) => isRenovate(user))
            .map(({ number }) => number);

          const deferred = new Set<number>();

          if (sandbox !== undefined) {
            const repositorySandbox = {
              createReadToken: () =>
                createRepositoryReadToken(app, { installationId, repo }),
              sandbox,
            };

            const pullRequest = {
              dryRun: settings.dryRun,
              log: repositoryLog,
              octokit,
              owner,
              repo,
              reviewer,
            };

            await forEachConcurrently(
              renovatePulls,
              SWEEP_SANDBOX_CONCURRENCY,
              async (pullNumber) => {
                // The lint fix reads the checks of the head the regeneration
                // leaves as it is.
                if (
                  (await regenerateAndLog({
                    ...pullRequest,
                    pullNumber,
                    regenerate,
                    regeneration: repositorySandbox,
                  })) ||
                  (await fixLintAndLog({
                    ...pullRequest,
                    fix: fixLint,
                    fixer,
                    lintFix: repositorySandbox,
                    pullNumber,
                  }))
                ) {
                  deferred.add(pullNumber);
                }
              }
            );
          }

          // One at a time, so a repository with many updates does not burst.
          for (const pullNumber of renovatePulls) {
            if (!deferred.has(pullNumber)) {
              // oxlint-disable-next-line no-await-in-loop -- see above
              await evaluate({
                log: repositoryLog,
                octokit,
                owner,
                precedentScanCache,
                pullNumber,
                repo,
                reviewer,
                settings,
              });
            }
          }
        } catch (error) {
          repositoryLog("error", "Renovate update evaluation failed", {
            owner,
            repo,
            ...loggableFailure.safeParse(error).data,
          });
        }
      })
  );
};
