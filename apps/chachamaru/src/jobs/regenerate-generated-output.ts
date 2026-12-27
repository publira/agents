import { stripVTControlCharacters } from "node:util";

import {
  addCommitToBranch,
  listChangedFiles,
  readOptionalRepositoryFile,
} from "@publira/github";
import type { Octokit } from "@publira/github";
import {
  DEFAULT_REGENERATION_TARGET_NAME,
  isRenovate,
  matchesAnyPathPattern,
  parseRegenerationConfig,
  readWorkflowEnv,
  REGENERATION_CONFIG_PATH,
  RENOVATE_LOGIN,
  triggeredRegenerationTargets,
} from "@publira/maintenance-policies";
import type {
  RegenerationConfig,
  RegenerationTarget,
} from "@publira/maintenance-policies";

import type { LogFields } from "#runtime/log.ts";
import type { GitFileChange } from "#sandbox/git-output.ts";
import {
  git,
  GIT_TIMEOUT_MS,
  readBlobs,
  readTokenOptions,
  runChecked,
  stageChanges,
  tail,
} from "#sandbox/git.ts";
import type { Sandbox, SessionSandbox } from "#sandbox/session.ts";

/** The subject of the bot's commit of regenerated output. */
export const REGENERATION_COMMIT_SUBJECT =
  "chore(gen): regenerate for the updated generator versions";

/**
 * The trailer of the bot's commit of regenerated output that names a target
 * it completed, once for each, so a later run regenerates only the rest.
 */
export const REGENERATED_TARGET_TRAILER = "Regenerated-target";

const REGENERATED_TARGET_LINE = new RegExp(
  `^${REGENERATED_TARGET_TRAILER}: (?<name>\\S+)$`,
  "gmu"
);

const FETCH_TIMEOUT_MS = 60_000;

// Where a setup command installs a generator; it is on the PATH of the
// setup commands and of the command.
const SHELL_PRELUDE =
  'mkdir -p "$HOME/.local/bin"\nexport PATH="$HOME/.local/bin:$PATH"\n';

export interface PlanRegenerationOptions {
  octokit: Octokit;
  owner: string;
  repo: string;
  pullNumber: number;
  /** The App's bot login, which authors the commit. */
  botLogin: string;
}

/** What a regeneration runs on, as JSON, which a session keeps. */
export interface RegenerationWork {
  owner: string;
  repo: string;
  pullNumber: number;
  headSha: string;
  /** The pull request's branch. */
  branch: string;
  /** Whether the repository is private, so the fetch needs a token. */
  private: boolean;
  /** The targets to regenerate, as the base branch declares them. */
  targets: RegenerationTarget[];
}

/** How a regeneration reaches GitHub. */
export interface RegenerateGeneratedOutputOptions {
  octokit: Octokit;
  /**
   * Creates a token that can only read the repository, which the sandbox
   * fetches a private repository with. A public one is fetched anonymously.
   */
  createReadToken: () => Promise<string>;
  /** Regenerates the output without committing it. */
  dryRun?: boolean;
}

interface RegeneratedPaths {
  /** The target's generated paths the command changed, which the commit takes. */
  paths: string[];
  /** The other paths the command changed, which the commit leaves out. */
  ignoredPaths: string[];
}

type FailedStep = "command" | "fetch" | "setup";

// Omits a key from each member of a union, keeping them apart.
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never;

/** What became of one target the pull request triggers. */
export type RegenerationTargetResult = { target: string } & (
  | { status: "skipped"; reason: string }
  | {
      /** The sandbox could not fetch the head, install, or regenerate. */
      status: "failed";
      step: FailedStep;
      exitCode: number;
      /** The end of the command's output. */
      output: string;
    }
  | {
      /** The regeneration threw, such as when the sandbox stopped. */
      status: "error";
      error: string;
    }
  | { status: "unchanged"; ignoredPaths: string[] }
  | ({ status: "would-commit" } & RegeneratedPaths)
  | ({ status: "committed"; commitSha: string } & RegeneratedPaths)
  | ({
      /** The branch moved while the job ran; its push is evaluated anew. */
      status: "head-moved";
    } & RegeneratedPaths)
);

export type RegenerateGeneratedOutputResult =
  | { status: "skipped"; headSha: string; reason: string }
  | {
      status: "evaluated";
      headSha: string;
      /** Every target the pull request triggers, in the declared order. */
      targets: RegenerationTargetResult[];
    };

export type PlannedRegeneration =
  | {
      /** Nothing is left to regenerate. */
      status: "settled";
      result: RegenerateGeneratedOutputResult;
      /**
       * Whether the pull request needs no regeneration, or has it already, so
       * that an earlier failure is over. Not so when the bot cannot tell, such
       * as for an invalid declaration.
       */
      upToDate: boolean;
    }
  | { status: "planned"; work: RegenerationWork };

type SandboxFailure = Omit<
  Extract<RegenerationTargetResult, { status: "failed" }>,
  "target"
>;

type SandboxResult =
  | SandboxFailure
  | {
      status: "regenerated";
      changes: GitFileChange[];
      /** The blobs of the generated files the command wrote. */
      blobs: Map<string, Buffer>;
    };

// The tools color their output in the sandbox even with NO_COLOR set, and the
// escape sequences show as text in a comment.
const failure = (
  step: FailedStep,
  {
    exitCode,
    stdout,
    stderr,
  }: { exitCode: number; stdout: string; stderr: string }
) => ({
  output: tail(stripVTControlCharacters(`${stdout}${stderr}`)),
  status: "failed" as const,
  exitCode,
  step,
});

/**
 * The directories a target has to itself. The targets share the sandbox and
 * run at the same time, so each has a checkout and a home of its own: one
 * target's changes are not taken for another's, and each finds the
 * generators its own setup installed.
 */
const directoriesOf = (
  sandbox: SessionSandbox,
  { name }: RegenerationTarget
) => ({
  home: `${sandbox.worktree}/${name}/home`,
  worktree: `${sandbox.worktree}/${name}/repository`,
});

/**
 * Checks out the head for a target; returns the failure of the fetch, if it
 * failed. The fetch does not store the read token, the only credential the
 * sandbox gets, where the setup or the command could read it.
 */
const checkOut = async (
  sandbox: Sandbox,
  { owner, repo, headSha }: RegenerationWork,
  worktree: string,
  readToken: string | undefined
): Promise<SandboxFailure | undefined> => {
  await runChecked(sandbox, {
    args: ["init", "--quiet", worktree],
    cmd: "git",
    timeoutMs: GIT_TIMEOUT_MS,
  });

  const fetch = await sandbox.run({
    args: [
      ...readTokenOptions(readToken),
      "-C",
      worktree,
      "fetch",
      "--quiet",
      "--depth=1",
      `https://github.com/${owner}/${repo}.git`,
      headSha,
    ],
    cmd: "git",
    // Fail rather than wait for a password.
    env: { GIT_TERMINAL_PROMPT: "0" },
    timeoutMs: FETCH_TIMEOUT_MS,
  });

  if (fetch.exitCode !== 0) {
    return failure("fetch", fetch);
  }

  await git(sandbox, worktree, "checkout", "--quiet", "--detach", "FETCH_HEAD");

  return undefined;
};

/**
 * Installs a target's generators, runs its command, and reads back what
 * changed under its generated paths.
 */
const regenerateInSandbox = async (
  sandbox: SessionSandbox,
  target: RegenerationTarget,
  env: Readonly<Record<string, string>>
): Promise<SandboxResult> => {
  const { home, worktree } = directoriesOf(sandbox, target);

  const shell = (script: string, timeoutMs: number) =>
    sandbox.run({
      args: ["-eo", "pipefail", "-c", `${SHELL_PRELUDE}${script}`],
      cmd: "bash",
      cwd: worktree,
      env: { ...env, CI: "true", HOME: home, NO_COLOR: "1" },
      timeoutMs,
    });

  for (const command of target.setup) {
    // oxlint-disable-next-line no-await-in-loop -- each builds on the last
    const setup = await shell(command, target.setupTimeout * 1000);

    if (setup.exitCode !== 0) {
      return failure("setup", setup);
    }
  }

  const regeneration = await shell(target.command, target.timeout * 1000);

  if (regeneration.exitCode !== 0) {
    return failure("command", regeneration);
  }

  const changes = await stageChanges(sandbox, worktree);

  const blobs = await readBlobs(
    sandbox,
    worktree,
    changes.flatMap(({ after, path }) =>
      after !== undefined && matchesAnyPathPattern(target.paths, path)
        ? [after.sha]
        : []
    )
  );

  return { blobs, changes, status: "regenerated" };
};

interface Skip {
  reason: string;
  /** Whether the output needs no regeneration, or has it already. */
  upToDate?: boolean;
}

interface Plan {
  /** The targets the pull request triggers. */
  targets: RegenerationTarget[];
}

interface PullRequestRefs {
  /** The base branch's name, whose tip has the current declaration. */
  baseBranch: string;
  /** The base GitHub recorded, which may be behind the branch's tip. */
  baseSha: string;
  headSha: string;
}

/**
 * Reads the declaration from the tip of the base branch, or why there is
 * none. The pull request's `base.sha` does not follow the branch, so a fix of
 * the declaration would not reach the pull requests already open.
 */
const readConfig = async (
  { octokit, owner, repo }: PlanRegenerationOptions,
  baseBranch: string
): Promise<RegenerationConfig | Skip> => {
  const source = await readOptionalRepositoryFile(octokit, {
    path: REGENERATION_CONFIG_PATH,
    ref: `refs/heads/${baseBranch}`,
    owner,
    repo,
  });

  if (source === undefined) {
    return {
      reason: `the base branch has no ${REGENERATION_CONFIG_PATH}`,
      upToDate: true,
    };
  }

  const parsed = parseRegenerationConfig(source);

  return parsed.result === "valid" ? parsed.config : { reason: parsed.reason };
};

/** Reads the head's workflow env that a target names, if any. */
const readEnv = async (
  octokit: Octokit,
  { owner, repo, headSha }: RegenerationWork,
  { workflowEnv }: RegenerationTarget
): Promise<Record<string, string> | Skip> => {
  if (workflowEnv === undefined) {
    return {};
  }

  const workflow = await readOptionalRepositoryFile(octokit, {
    path: workflowEnv,
    ref: headSha,
    owner,
    repo,
  });

  if (workflow === undefined) {
    return { reason: `the head has no ${workflowEnv}` };
  }

  try {
    return readWorkflowEnv(workflow);
  } catch (error) {
    return {
      reason: `${workflowEnv}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
};

const isSkip = <T extends Plan | RegenerationConfig | Record<string, string>>(
  value: T | Skip
): value is Skip => "reason" in value;

type ComparedCommit = Awaited<
  ReturnType<Octokit["rest"]["repos"]["compareCommitsWithBasehead"]>
>["data"]["commits"][number];

/**
 * The targets the bot's regeneration commits on top of the head completed.
 * A commit that names none, which the bot made before a declaration had
 * targets, completed the single regeneration a declaration without targets
 * is read as, and no target declared since. Any other commit on top, such as
 * Renovate's rewrite, leaves none completed.
 */
const completedTargets = (
  commits: readonly ComparedCommit[],
  { botLogin, headSha }: { botLogin: string; headSha: string }
): ReadonlySet<string> => {
  const completed = new Set<string>();

  if (commits.at(-1)?.sha !== headSha) {
    return completed;
  }

  for (const { author, commit } of commits.toReversed()) {
    if (
      author?.login !== botLogin ||
      commit.message.split("\n", 1)[0] !== REGENERATION_COMMIT_SUBJECT
    ) {
      break;
    }

    const names = [...commit.message.matchAll(REGENERATED_TARGET_LINE)].map(
      ({ groups }) => groups?.name ?? ""
    );

    for (const name of names.length === 0
      ? [DEFAULT_REGENERATION_TARGET_NAME]
      : names) {
      completed.add(name);
    }
  }

  return completed;
};

/**
 * Decides which targets the pull request calls for: the base branch
 * declares them, Renovate's commits change a file they name, as the
 * approval reads them, and the bot's regeneration commits on top of the
 * head have not completed them already.
 */
const planTargets = async (
  options: PlanRegenerationOptions,
  { baseBranch, baseSha, headSha }: PullRequestRefs
): Promise<Plan | Skip> => {
  const { octokit, owner, repo, botLogin } = options;
  const config = await readConfig(options, baseBranch);

  if (isSkip(config)) {
    return config;
  }

  const { data: comparison } =
    await octokit.rest.repos.compareCommitsWithBasehead({
      basehead: `${baseSha}...${headSha}`,
      owner,
      repo,
    });

  const completed = completedTargets(comparison.commits, {
    botLogin,
    headSha,
  });

  const renovateFiles = await Promise.all(
    comparison.commits
      // As the approval reads them: by the author's login.
      .filter(({ author }) => author?.login === RENOVATE_LOGIN)
      .map(({ sha }) => listChangedFiles(octokit, { owner, repo, sha }))
  );

  const triggered = triggeredRegenerationTargets(config, renovateFiles.flat());

  if (triggered.length === 0) {
    return {
      reason: "Renovate's commits change no file that calls for a regeneration",
      upToDate: true,
    };
  }

  const targets = triggered.filter(({ name }) => !completed.has(name));

  return targets.length === 0
    ? { reason: "the head is the bot's regeneration already", upToDate: true }
    : { targets };
};

type Regenerated = {
  status: "regenerated";
  target: RegenerationTarget;
  /** The changes under the target's generated paths. */
  committed: GitFileChange[];
  blobs: Map<string, Buffer>;
} & RegeneratedPaths;

/** What a target's sandbox regenerated, before the commit. */
type TargetRun =
  | Exclude<
      RegenerationTargetResult,
      { status: "committed" | "head-moved" | "would-commit" }
    >
  | Regenerated;

/**
 * Runs a step of one target. It never throws, so one target's failure leaves
 * the others' output to commit.
 */
const runStep = async <T>(
  { name }: RegenerationTarget,
  step: () => Promise<T>
): Promise<T | (RegenerationTargetResult & { status: "error" })> => {
  try {
    return await step();
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : String(error),
      status: "error",
      target: name,
    };
  }
};

/**
 * Regenerates one target in its checkout and splits what changed into its
 * generated paths and the rest.
 */
const regenerateTarget = async (
  sandbox: SessionSandbox,
  octokit: Octokit,
  work: RegenerationWork,
  target: RegenerationTarget
): Promise<TargetRun> => {
  const env = await readEnv(octokit, work, target);

  if (isSkip(env)) {
    return { reason: env.reason, status: "skipped", target: target.name };
  }

  const regenerated = await regenerateInSandbox(sandbox, target, env);

  if (regenerated.status === "failed") {
    return { ...regenerated, target: target.name };
  }

  const isGenerated = ({ path }: GitFileChange) =>
    matchesAnyPathPattern(target.paths, path);

  const committed = regenerated.changes.filter(isGenerated);

  const ignoredPaths = regenerated.changes
    .filter((change) => !isGenerated(change))
    .map(({ path }) => path);

  return committed.length === 0
    ? { ignoredPaths, status: "unchanged", target: target.name }
    : {
        blobs: regenerated.blobs,
        paths: committed.map(({ path }) => path),
        status: "regenerated",
        committed,
        ignoredPaths,
        target,
      };
};

const contentOf =
  (blobs: ReadonlyMap<string, Buffer>) =>
  ({ after, path }: GitFileChange) => {
    if (after === undefined) {
      return null;
    }

    const content = blobs.get(after.sha);

    if (content === undefined) {
      throw new Error(`The sandbox did not return ${path}`);
    }

    return content;
  };

/**
 * Decides what to regenerate on a Renovate pull request, from what GitHub
 * tells: the targets whose files, such as a generator's pinned version, it
 * changes, as the repository declares them in
 * {@link REGENERATION_CONFIG_PATH} at the tip of the base branch, except those
 * the bot's regeneration commits on top of the head completed.
 */
export const planRegeneration = async (
  options: PlanRegenerationOptions
): Promise<PlannedRegeneration> => {
  const { octokit, owner, repo, pullNumber } = options;

  const { data: pullRequest } = await octokit.rest.pulls.get({
    pull_number: pullNumber,
    owner,
    repo,
  });

  const headSha = pullRequest.head.sha;

  const skip = (reason: string, upToDate = false): PlannedRegeneration => ({
    result: { headSha, reason, status: "skipped" },
    status: "settled",
    upToDate,
  });

  if (!isRenovate(pullRequest.user)) {
    return skip("Renovate did not open the pull request");
  }

  if (pullRequest.state !== "open") {
    return skip("the pull request is closed");
  }

  if (pullRequest.head.repo?.full_name !== pullRequest.base.repo.full_name) {
    return skip("its branch is in another repository");
  }

  const planned = await planTargets(options, {
    baseBranch: pullRequest.base.ref,
    baseSha: pullRequest.base.sha,
    headSha,
  });

  return isSkip(planned)
    ? skip(planned.reason, planned.upToDate)
    : {
        status: "planned",
        work: {
          branch: pullRequest.head.ref,
          private: pullRequest.base.repo.private,
          targets: planned.targets,
          headSha,
          owner,
          pullNumber,
          repo,
        },
      };
};

/**
 * Regenerates the output of a repository's code generators on a planned
 * head, and commits the generated paths that changed to the pull request's
 * branch. Renovate rewrites the generators' versions but cannot run them, so
 * the repository's CI would reject such a pull request until someone did.
 *
 * The targets run at the same time, and each contributes only its own
 * generated paths to one commit; a target that fails leaves the others'
 * output to commit.
 *
 * The declaration is read from the base branch, so a pull request cannot
 * widen what the bot commits. The command runs the pull request's own code,
 * in a sandbox with no write credential; the generators are the versions the
 * head's workflow pins, the ones CI verifies the output with. No model is
 * asked.
 *
 * It commits only when the generated files differ from the head's, on top
 * of the head and only as a fast-forward. Renovate may discard the commit
 * when it rewrites its branch; the evaluation of that push brings it back.
 */
export const regenerateGeneratedOutput = async (
  sandbox: SessionSandbox,
  work: RegenerationWork,
  { octokit, createReadToken, dryRun = false }: RegenerateGeneratedOutputOptions
): Promise<RegenerateGeneratedOutputResult> => {
  const { owner, repo, headSha } = work;
  const readToken = work.private ? await createReadToken() : undefined;

  const checkouts = await Promise.all(
    work.targets.map((target) =>
      runStep(target, async () => {
        const { worktree } = directoriesOf(sandbox, target);
        const failed = await checkOut(sandbox, work, worktree, readToken);

        return failed && { ...failed, target: target.name };
      })
    )
  );

  // No target's code starts before every fetch is done: a process in the
  // sandbox can read the arguments of another, the read token among them.
  const runs = await Promise.all(
    work.targets.map(
      (target, index): Promise<TargetRun> | TargetRun =>
        checkouts[index] ??
        runStep(target, () => regenerateTarget(sandbox, octokit, work, target))
    )
  );

  const regenerated = runs.filter(
    (run): run is Regenerated => run.status === "regenerated"
  );

  const evaluated = (
    outcome: (
      paths: RegeneratedPaths
    ) => DistributiveOmit<
      Extract<
        RegenerationTargetResult,
        { status: "committed" | "head-moved" | "would-commit" }
      >,
      "target"
    >
  ): RegenerateGeneratedOutputResult => ({
    headSha,
    status: "evaluated",
    targets: runs.map((run) =>
      run.status === "regenerated"
        ? {
            ...outcome({ ignoredPaths: run.ignoredPaths, paths: run.paths }),
            target: run.target.name,
          }
        : run
    ),
  });

  if (regenerated.length === 0 || dryRun) {
    return evaluated((paths) => ({ ...paths, status: "would-commit" }));
  }

  // The targets' generated paths do not overlap, so neither do their
  // changes.
  const committed = regenerated.flatMap(({ blobs, committed: changes }) =>
    changes.map((change) => ({ blobs, change }))
  );

  const commit = await addCommitToBranch(octokit, {
    branch: work.branch,
    files: Object.fromEntries(
      committed.map(({ blobs, change }) => [
        change.path,
        contentOf(blobs)(change),
      ])
    ),
    message: [
      REGENERATION_COMMIT_SUBJECT,
      `Ran on ${headSha}:`,
      regenerated
        .map(({ target }) => `- ${target.name}: \`${target.command}\``)
        .join("\n"),
      // Those it commits and those whose output is current.
      [
        ...regenerated.map(({ target }) => target.name),
        ...runs.flatMap((run) =>
          run.status === "unchanged" ? [run.target] : []
        ),
      ]
        .map((name) => `${REGENERATED_TARGET_TRAILER}: ${name}`)
        .join("\n"),
    ].join("\n\n"),
    modes: Object.fromEntries(
      committed.flatMap(({ change: { after, path } }) =>
        after === undefined ? [] : [[path, after.mode]]
      )
    ),
    headSha,
    owner,
    repo,
  });

  return evaluated((paths) =>
    commit.status === "moved"
      ? { ...paths, status: "head-moved" }
      : { ...paths, commitSha: commit.sha, status: "committed" }
  );
};

// The statuses after which the bot moved the head, or would in a dry run.
const HEAD_MOVING_STATUSES = new Set<RegenerationTargetResult["status"]>([
  "committed",
  "head-moved",
  "would-commit",
]);

/** Whether the bot moved the head, or would in a dry run. */
export const regenerationMovesHead = (
  result: RegenerateGeneratedOutputResult
): boolean =>
  result.status === "evaluated" &&
  result.targets.some(({ status }) => HEAD_MOVING_STATUSES.has(status));

/**
 * The fields of a result to log, without file contents: one line for each
 * target, or one for a pull request the job left alone.
 */
export const summarizeRegenerationResult = (
  result: RegenerateGeneratedOutputResult
): LogFields[] =>
  result.status === "skipped"
    ? [
        {
          headSha: result.headSha,
          modelInvoked: false,
          reason: result.reason,
          status: result.status,
        },
      ]
    : result.targets.map((target) => ({
        commit: target.status === "committed" ? target.commitSha : undefined,
        error: target.status === "error" ? target.error : undefined,
        exitCode: target.status === "failed" ? target.exitCode : undefined,
        headSha: result.headSha,
        ignoredPaths:
          "ignoredPaths" in target ? target.ignoredPaths : undefined,
        modelInvoked: false,
        output: target.status === "failed" ? target.output : undefined,
        paths: "paths" in target ? target.paths : undefined,
        reason: target.status === "skipped" ? target.reason : undefined,
        status: target.status,
        step: target.status === "failed" ? target.step : undefined,
        target: target.target,
      }));
