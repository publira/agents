import { createRepositoryReadToken } from "@publira/github";
import type { GitHubApp, Octokit } from "@publira/github";

import type { LintFindingsModelOutcome } from "#ai/lint-findings.ts";
import { loggableFailure, withFields } from "#runtime/log.ts";
import type { Log } from "#runtime/log.ts";
import type { SessionSandbox } from "#sandbox/session.ts";

import {
  finishLintFix,
  prepareLintFix,
  summarizeLintFixResult,
} from "./apply-lint-fixes.ts";
import type {
  ApplyLintFixesResult,
  LintFixAttempt,
  LintFixTarget,
} from "./apply-lint-fixes.ts";
import {
  askReleaseAgeExemption,
  summarizeReleaseAgeExemptionResult,
} from "./exempt-release-age-violations.ts";

/** What a session of the lint fix works on, as JSON. */
export interface LintFixSessionTarget extends LintFixTarget {
  /** The App's installation the repository belongs to. */
  installationId: number;
}

/** Starts the session of a lint fix and returns its ID. */
export type StartLintFix = (target: LintFixSessionTarget) => Promise<string>;

export interface LintFixSessionOptions {
  /** `undefined` when the GitHub App is not configured. */
  app: GitHubApp | undefined;
  /** Opens the session's sandbox. */
  openSandbox: () => Promise<SessionSandbox>;
  /** Fixes the files without committing them or commenting. */
  dryRun: boolean;
  log: Log;
  /** Replaced in tests. */
  jobs?: Partial<{
    exempt: typeof askReleaseAgeExemption;
    finish: typeof finishLintFix;
    prepare: typeof prepareLintFix;
  }>;
}

const fieldsOf = (
  { installationId, owner, repo, pullNumber }: LintFixSessionTarget,
  dryRun: boolean
) => ({
  installation: installationId,
  pullRequest: pullNumber,
  dryRun,
  owner,
  repo,
});

const connect = async (
  app: GitHubApp | undefined,
  { installationId }: LintFixSessionTarget
) => {
  if (app === undefined) {
    throw new Error("The GitHub App is not configured");
  }

  const [octokit, botLogin] = await Promise.all([
    app.getInstallationOctokit(installationId),
    app.getBotLogin(),
  ]);

  return { app, botLogin, octokit };
};

const logResult = (log: Log, result: ApplyLintFixesResult) => {
  log(
    result.status === "failed" || result.status === "refused" ? "warn" : "info",
    "Lint fix evaluated",
    summarizeLintFixResult(result)
  );
};

/**
 * Asks whether to exempt the versions that pnpm refused for
 * `minimumReleaseAge` on a head whose install failed, or commits the entries
 * a maintainer already approved, and logs the outcome or the failure.
 */
const askExemptionAndLog = async (
  target: LintFixSessionTarget,
  { octokit, botLogin }: { octokit: Octokit; botLogin: string },
  reading: Parameters<typeof askReleaseAgeExemption>[0]["reading"],
  {
    dryRun,
    log,
    exempt,
  }: {
    dryRun: boolean;
    log: Log;
    exempt: typeof askReleaseAgeExemption;
  }
) => {
  const { headSha, owner, pullNumber, repo } = target;

  const exemptionLog = withFields(log, {
    ...fieldsOf(target, dryRun),
    job: "exempt-release-age-violations",
  });

  try {
    const result = await exempt({
      botLogin,
      dryRun,
      headSha,
      octokit,
      owner,
      pullNumber,
      reading,
      repo,
    });

    exemptionLog(
      result.status === "refused" ? "warn" : "info",
      "Release age exemption evaluated",
      summarizeReleaseAgeExemptionResult(result)
    );
  } catch (error) {
    // The install keeps failing until a maintainer acts or the window ends.
    exemptionLog("error", "Release age exemption failed", {
      ...loggableFailure.safeParse(error).data,
      modelInvoked: false,
    });
  }
};

/**
 * What the session of a lint fix does before the model: runs the automatic
 * fix, and settles the pull request when it leaves nothing for the model.
 * Returns the attempt when the model takes over. When pnpm refused to
 * install the head for `minimumReleaseAge`, it asks whether to exempt the
 * versions instead. It logs the outcome or the failure and does not throw.
 */
export const prepareLintFixAndLog = async (
  target: LintFixSessionTarget,
  {
    app,
    openSandbox,
    dryRun,
    log,
    jobs: { exempt = askReleaseAgeExemption, prepare = prepareLintFix } = {},
  }: LintFixSessionOptions
): Promise<LintFixAttempt | undefined> => {
  const lintFixLog = withFields(log, {
    ...fieldsOf(target, dryRun),
    job: "apply-lint-fixes",
  });

  try {
    const github = await connect(app, target);

    const prepared = await prepare(await openSandbox(), target, {
      botLogin: github.botLogin,
      createReadToken: () => createRepositoryReadToken(github.app, target),
      octokit: github.octokit,
      dryRun,
    });

    if (prepared.status === "asking") {
      return prepared.attempt;
    }

    const { result } = prepared;
    logResult(lintFixLog, result);

    if (result.status === "failed" && result.releaseAge !== undefined) {
      await askExemptionAndLog(target, github, result.releaseAge, {
        dryRun,
        exempt,
        log,
      });
    }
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
 * What the session of a lint fix does after the model: checks what it
 * changed, and commits or comments. It logs the outcome or the failure and
 * does not throw.
 */
export const finishLintFixAndLog = async (
  target: LintFixSessionTarget,
  work: { attempt: LintFixAttempt; outcome: LintFindingsModelOutcome },
  {
    app,
    openSandbox,
    dryRun,
    log,
    jobs: { finish = finishLintFix } = {},
  }: LintFixSessionOptions
): Promise<void> => {
  const lintFixLog = withFields(log, {
    ...fieldsOf(target, dryRun),
    job: "apply-lint-fixes",
  });

  try {
    const { botLogin, octokit } = await connect(app, target);

    logResult(
      lintFixLog,
      await finish(await openSandbox(), target, work, {
        botLogin,
        dryRun,
        octokit,
      })
    );
  } catch (error) {
    // The automatic fix is not committed either; a later evaluation of the
    // head starts over.
    lintFixLog("error", "Lint fix failed", {
      ...loggableFailure.safeParse(error).data,
      modelInvoked: true,
    });
  }
};
