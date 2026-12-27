import { listAppRepositories } from "@publira/github";
import type { GitHubApp, Octokit } from "@publira/github";
import { isRenovate } from "@publira/maintenance-policies";

import { loggableFailure, withFields } from "#runtime/log.ts";
import type { Log } from "#runtime/log.ts";
import type { Settings } from "#runtime/settings.ts";

import { planLintFix, summarizeLintFixResult } from "./apply-lint-fixes.ts";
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
  resolveRegenerationFailure,
  summarizeRegenerationComment,
} from "./comment-on-regeneration-failure.ts";
import { minimizeOutdatedReleaseAgeQuestions } from "./exempt-release-age-violations.ts";
import type { StartLintFix } from "./lint-fix-session.ts";
import {
  planRegeneration,
  summarizeRegenerationResult,
} from "./regenerate-generated-output.ts";
import type {
  PlannedRegeneration,
  RegenerationWork,
} from "./regenerate-generated-output.ts";
import {
  summarizeLockFileSyncResult,
  syncDevContainerLockFile,
} from "./sync-devcontainer-lock-file.ts";
import type { SyncDevContainerLockFileResult } from "./sync-devcontainer-lock-file.ts";

export interface RenovateUpdateJobs {
  minimizeOutdatedQuestions: typeof minimizeOutdatedReleaseAgeQuestions;
  syncLockFile: typeof syncDevContainerLockFile;
  planRegeneration: typeof planRegeneration;
  resolveRegenerationFailure: typeof resolveRegenerationFailure;
  approve: typeof approveEquivalentRenovateUpdate;
  autoMerge: typeof autoMergeRenovateUpdate;
}

// The outcomes after which the head the evaluation read is not the one to
// decide on: the bot's lock file commit moves it, or would in a dry run, or it
// moved already. The push is delivered as `synchronize` and evaluated then.
const DEFERRING_SYNC_STATUSES = new Set<
  SyncDevContainerLockFileResult["status"]
>(["committed", "head-moved", "would-commit"]);

/** What a session of the regeneration works on, as JSON. */
export interface RegenerationSessionTarget extends RegenerationWork {
  /** The App's installation the repository belongs to. */
  installationId: number;
}

/** The head of a pull request, which has at most one regeneration at a time. */
export type RegenerationHead = Pick<
  RegenerationWork,
  "headSha" | "owner" | "pullNumber" | "repo"
>;

/**
 * Starts the session that regenerates a head's generated output and returns
 * its ID. While it runs, another start for the same head does nothing.
 */
export type StartRegeneration = (
  target: RegenerationSessionTarget
) => Promise<string>;

/** Whether a session regenerates a head's generated output now. */
export type IsRegenerating = (head: RegenerationHead) => Promise<boolean>;

/**
 * How an evaluation meets the regeneration of generated output. One of a
 * head that is new, or the hourly sweep's, starts it when the pull request
 * calls for it. Any other, such as after a check completed, has no new output
 * to regenerate and only waits for a regeneration under way. The session of a
 * regeneration names the head whose output it left as it is.
 */
export type RegenerationAccess =
  | { start: StartRegeneration }
  | { isRunning: IsRegenerating }
  | { settledHead: string };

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
  /** The App's installation the repository belongs to. */
  installationId: number;
  regeneration: RegenerationAccess;
  precedentScanCache?: PrecedentScanCache;
  /** Replaced in tests. */
  jobs?: Partial<RenovateUpdateJobs>;
}

interface RegenerationOptions {
  octokit: Octokit;
  owner: string;
  repo: string;
  pullNumber: number;
  reviewer: string;
  installationId: number;
  dryRun: boolean;
  log: Log;
  plan: typeof planRegeneration;
  resolveFailure: typeof resolveRegenerationFailure;
}

/** Whether approval and auto-merge wait, or the head they may decide on. */
type RegenerationVerdict =
  | { waits: true }
  | {
      waits: false;
      /** `undefined` when the regeneration could not be planned. */
      headSha: string | undefined;
    };

/**
 * Minimizes the comment on an earlier failure of a pull request that needs no
 * regeneration any more, or has it already: no session that could do so
 * starts for it.
 */
const resolveEarlierFailure = async (
  headSha: string,
  {
    octokit,
    owner,
    repo,
    pullNumber,
    reviewer,
    dryRun,
    log,
    resolveFailure,
  }: RegenerationOptions
): Promise<void> => {
  try {
    const result = await resolveFailure({
      botLogin: reviewer,
      dryRun,
      headSha,
      octokit,
      owner,
      pullNumber,
      repo,
    });

    // Only a change is worth a line: most pull requests have no comment.
    if (result.status !== "left") {
      log(
        "info",
        "Regeneration failure comment evaluated",
        summarizeRegenerationComment(result)
      );
    }
  } catch (error) {
    // The comment only stays expanded, until the next evaluation.
    log("warn", "Regeneration failure comment not kept", {
      ...loggableFailure.safeParse(error).data,
      modelInvoked: false,
    });
  }
};

/**
 * Starts the regeneration of a pull request's generated output when it calls
 * for one, which the rest then waits for.
 */
const startRegeneration = async (
  start: StartRegeneration,
  options: RegenerationOptions
): Promise<RegenerationVerdict> => {
  const {
    octokit,
    owner,
    repo,
    pullNumber,
    reviewer,
    installationId,
    log,
    plan,
  } = options;

  let planned: PlannedRegeneration;

  try {
    planned = await plan({
      botLogin: reviewer,
      octokit,
      owner,
      pullNumber,
      repo,
    });
  } catch (error) {
    // The output stays as it is; the repository's CI tells whether it is
    // stale, and approval waits for CI.
    log(
      "error",
      "Generated output regeneration failed",
      loggableFailure.safeParse(error).data
    );

    return { headSha: undefined, waits: false };
  }

  if (planned.status === "settled") {
    for (const summary of summarizeRegenerationResult(planned.result)) {
      log("info", "Generated output regeneration evaluated", {
        ...summary,
        evaluationDeferred: false,
      });
    }

    if (planned.upToDate) {
      await resolveEarlierFailure(planned.result.headSha, options);
    }

    return { headSha: planned.result.headSha, waits: false };
  }

  const session = await start({ ...planned.work, installationId });
  log("info", "Generated output regeneration started", {
    session,
    evaluationDeferred: true,
    headSha: planned.work.headSha,
    targets: planned.work.targets.map(({ name }) => name),
  });

  return { waits: true };
};

/** Waits when a session regenerates the pull request's head now. */
const isRegenerating = async (
  isRunning: IsRegenerating,
  { octokit, owner, repo, pullNumber, log }: RegenerationOptions
): Promise<RegenerationVerdict> => {
  const {
    data: {
      head: { sha: headSha },
    },
  } = await octokit.rest.pulls.get({ pull_number: pullNumber, owner, repo });

  const running = await isRunning({ headSha, owner, pullNumber, repo });

  if (running) {
    log("info", "Generated output regeneration still running", {
      evaluationDeferred: true,
      headSha,
    });
  }

  return running ? { waits: true } : { headSha, waits: false };
};

/**
 * Tells whether approval and auto-merge wait for a regeneration: its session
 * evaluates the pull request once it is done, or the push of its commit is
 * evaluated. Otherwise, they may decide only on the head this looked at: one
 * pushed since may have a regeneration of its own.
 */
const checkRegeneration = async (
  regeneration: RegenerationAccess,
  options: RegenerationOptions
): Promise<RegenerationVerdict> => {
  if ("settledHead" in regeneration) {
    return { headSha: regeneration.settledHead, waits: false };
  }

  try {
    return await ("start" in regeneration
      ? startRegeneration(regeneration.start, options)
      : isRegenerating(regeneration.isRunning, options));
  } catch (error) {
    // A session may run all the same, so nothing is decided on the head; the
    // next sweep evaluates it.
    options.log("error", "Generated output regeneration failed", {
      ...loggableFailure.safeParse(error).data,
      evaluationDeferred: true,
    });

    return { waits: true };
  }
};

export interface StartLintFixOptions {
  octokit: Octokit;
  owner: string;
  repo: string;
  pullNumber: number;
  /** The App's bot login, which authors the commit. */
  reviewer: string;
  installationId: number;
  dryRun: boolean;
  log: Log;
  /** Starts the session that applies the lint fix. */
  start: StartLintFix;
  /** Replaced in tests. */
  plan?: typeof planLintFix;
}

/**
 * Starts the lint fix of a Renovate pull request whose checks failed, in a
 * session of its own, or logs why there is none. It does not wait for the
 * session, which logs its outcome itself: approval and auto-merge refuse a
 * head with a failed check, and the push of the bot's commit is evaluated
 * anew.
 */
export const startLintFixAndLog = async ({
  octokit,
  owner,
  repo,
  pullNumber,
  reviewer,
  installationId,
  dryRun,
  log,
  start,
  plan = planLintFix,
}: StartLintFixOptions): Promise<void> => {
  const lintFixLog = withFields(log, {
    job: "apply-lint-fixes",
    pullRequest: pullNumber,
    dryRun,
    owner,
    repo,
  });

  try {
    const planned = await plan({
      botLogin: reviewer,
      octokit,
      owner,
      pullNumber,
      repo,
    });

    if (planned.status === "settled") {
      lintFixLog(
        "info",
        "Lint fix evaluated",
        summarizeLintFixResult(planned.result)
      );

      return;
    }

    const session = await start({ ...planned.target, installationId });
    lintFixLog("info", "Lint fix started", {
      headSha: planned.target.headSha,
      session,
    });
  } catch (error) {
    // The files stay as they are, and CI keeps rejecting them.
    lintFixLog(
      "error",
      "Lint fix failed",
      loggableFailure.safeParse(error).data
    );
  }
};

/**
 * Evaluates one Renovate pull request: minimizes the bot's questions about
 * release age exemptions that no longer ask for anything, syncs the Dev
 * Container lock files with the Features it bumps, starts the regeneration
 * of the output of the generators it updates, approves it when it is the
 * same update a maintainer approved elsewhere, then has it auto-merged when
 * that is on and allowed.
 *
 * A head that the bot commits to, or would in a dry run, is neither approved
 * nor merged: the commit's push is evaluated instead. Nor is one whose
 * regeneration runs: its session evaluates the rest. A head pushed after the
 * regeneration was looked at is left to its own evaluation. The auto-merge
 * runs even when the approval did not, or auto-merge is off, to take back a
 * decision a new head made stale, and does only that while a regeneration it
 * started runs. In a dry run, each only logs what it would do. Each logs its
 * outcome and failure, and none throws.
 */
export const evaluateRenovateUpdate = async ({
  octokit,
  owner,
  repo,
  pullNumber,
  reviewer,
  settings: { dryRun, renovateAutoMerge },
  log,
  installationId,
  regeneration,
  precedentScanCache,
  jobs: {
    minimizeOutdatedQuestions = minimizeOutdatedReleaseAgeQuestions,
    syncLockFile = syncDevContainerLockFile,
    planRegeneration: plan = planRegeneration,
    resolveRegenerationFailure: resolveFailure = resolveRegenerationFailure,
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

  const autoMergeLog = withFields(log, {
    ...fields,
    job: "auto-merge-renovate-update",
  });

  const autoMergeAndLog = async (
    scope: Pick<
      Parameters<typeof autoMergeRenovateUpdate>[0],
      "headSha" | "withdrawOnly"
    >
  ) => {
    try {
      const result = await autoMerge({
        ...location,
        ...scope,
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

  const verdict = await checkRegeneration(regeneration, {
    log: withFields(log, { ...fields, job: "regenerate-generated-output" }),
    dryRun,
    installationId,
    octokit,
    owner,
    plan,
    pullNumber,
    repo,
    resolveFailure,
    reviewer,
  });

  if (verdict.waits) {
    // The bot's auto-merge of an earlier head would merge this one before
    // its output is current. Any other evaluation found it on this head.
    if ("start" in regeneration) {
      await autoMergeAndLog({ withdrawOnly: true });
    }

    return;
  }

  const { headSha } = verdict;

  const approvalLog = withFields(log, {
    ...fields,
    job: "approve-equivalent-renovate-update",
  });

  try {
    const result = await approve({ ...location, headSha, reviewer });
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

  await autoMergeAndLog({ headSha });
};

export interface EvaluateRenovateUpdatesEverywhereOptions {
  app: GitHubApp;
  log: Log;
  settings: RenovateUpdateSettings;
  /** Only the pull requests from this branch, such as after a precedent merged. */
  headRef?: string;
  regeneration: RegenerationAccess;
  /** Starts the lint fix of the pull requests whose checks failed. */
  startLintFix?: StartLintFix;
  /** Replaced in tests. */
  evaluate?: typeof evaluateRenovateUpdate;
  /** Replaced in tests. */
  planFix?: typeof planLintFix;
}

/**
 * Runs {@link evaluateRenovateUpdate} on every open Renovate pull request in
 * the unarchived repositories the App is installed on. A repository that
 * fails is logged, and the others still run.
 *
 * With `startLintFix`, it also starts the lint fix of those whose checks
 * failed. Like the regeneration it starts, that runs on its own, and the
 * commit of whichever is done first is a new head, which the other then
 * leaves alone and which is evaluated on its push.
 */
export const evaluateRenovateUpdatesEverywhere = async ({
  app,
  log,
  settings,
  headRef,
  regeneration,
  startLintFix,
  evaluate = evaluateRenovateUpdate,
  planFix = planLintFix,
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

          // One at a time, so a repository with many updates does not burst.
          for (const pullNumber of renovatePulls) {
            if (startLintFix !== undefined) {
              // oxlint-disable-next-line no-await-in-loop -- see above
              await startLintFixAndLog({
                dryRun: settings.dryRun,
                log: repositoryLog,
                plan: planFix,
                start: startLintFix,
                installationId,
                octokit,
                owner,
                pullNumber,
                repo,
                reviewer,
              });
            }

            // oxlint-disable-next-line no-await-in-loop -- see above
            await evaluate({
              log: repositoryLog,
              installationId,
              octokit,
              owner,
              precedentScanCache,
              pullNumber,
              regeneration,
              repo,
              reviewer,
              settings,
            });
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
