import { isDeepStrictEqual } from "node:util";

import {
  commitToBranch,
  createRepositoryReadToken,
  ensurePullRequest,
  listAppRepositories,
  listCommitFiles,
  readOptionalRepositoryFile,
} from "@publira/github";
import type { GitHubApp, Octokit, TreeFile } from "@publira/github";
import {
  diffSkillsLocks,
  isAgentSkillsPath,
  SKILLS_LOCK_FILE,
} from "@publira/maintenance-policies";
import type { SkillChange } from "@publira/maintenance-policies";

import { loggableFailure, withFields } from "#runtime/log.ts";
import type { Log, LogFields } from "#runtime/log.ts";
import { parseStagedFiles } from "#sandbox/git-output.ts";
import type { GitFile, GitFileChange } from "#sandbox/git-output.ts";
import {
  git,
  readBlobs,
  readTokenOptions,
  stageChanges,
  tail,
} from "#sandbox/git.ts";
import type { SessionSandbox } from "#sandbox/session.ts";

import { connect } from "./session-options.ts";
import type { SessionOptions } from "./session-options.ts";

// renovate: datasource=npm depName=skills
export const SKILLS_VERSION = "1.12.1";

/** The branch the update pull request comes from. */
export const SKILLS_UPDATE_BRANCH = "chachamaru/update-agent-skills";

const TITLE = "chore(skills): update agent skills";

/**
 * The directory npm takes for its project instead of the repository, in the
 * sandbox. npm refuses to run in a project whose `devEngines` name another
 * Node.js version than the sandbox's, though the update runs none of the
 * project's code. This directory has no `package.json` and no installed
 * packages, and the skills CLI still runs in the repository.
 */
const NPM_PREFIX = "/tmp";

/** The arguments of the `npx` command that updates the skills. */
const UPDATE_ARGS = [
  "--prefix",
  NPM_PREFIX,
  "-y",
  `skills@${SKILLS_VERSION}`,
  "update",
  "-p",
  "-y",
] as const;

const CLONE_TIMEOUT_MS = 60_000;
const UPDATE_TIMEOUT_MS = 120_000;

/** What an update of agent skills runs on, as JSON, which a session keeps. */
export interface SkillsUpdateTarget {
  owner: string;
  repo: string;
  /** The default branch. */
  branch: string;
  /** Whether the repository is private, so the clone needs a token. */
  private: boolean;
}

/** What a session of the skills update works on, as JSON. */
export interface SkillsUpdateSessionTarget extends SkillsUpdateTarget {
  /** The App's installation the repository belongs to. */
  installationId: number;
}

/** Starts the session that updates a repository's skills; returns its ID. */
export type StartSkillsUpdate = (
  target: SkillsUpdateSessionTarget
) => Promise<string>;

/** How a skills update reaches GitHub. */
export interface UpdateAgentSkillsOptions {
  octokit: Octokit;
  /**
   * Creates a token that can only read the repository, which the sandbox
   * clones a private repository with. A public one is cloned anonymously.
   */
  createReadToken: () => Promise<string>;
  /** Runs the update without pushing a branch or opening a pull request. */
  dryRun?: boolean;
}

interface SkillsUpdatePlan {
  /** The commit of the default branch the update ran on. */
  baseSha: string;
  skills: SkillChange[];
  /** The paths the update changed that the commit takes. */
  paths: string[];
  /** The paths the update changed that the commit leaves out. */
  ignoredPaths: string[];
}

export type UpdateAgentSkillsResult =
  | {
      /** The sandbox could not clone the repository or update its skills. */
      status: "failed";
      step: "clone" | "update";
      exitCode: number;
      /** The end of the command's output. */
      output: string;
    }
  | { status: "unchanged"; baseSha: string; ignoredPaths: string[] }
  | ({ status: "planned" } & SkillsUpdatePlan)
  | ({
      status: "pull-request";
      /** `false` when the open pull request already held the update. */
      committed: boolean;
      pullRequest: { number: number; url: string; created: boolean };
    } & SkillsUpdatePlan);

type SandboxUpdateResult =
  | Extract<UpdateAgentSkillsResult, { status: "failed" }>
  | {
      status: "updated";
      baseSha: string;
      changes: GitFileChange[];
      /** Every file after the update, by path. */
      files: Map<string, GitFile>;
      /** The blobs of the files the update wrote under the skill paths. */
      blobs: Map<string, Buffer>;
    };

/**
 * Clones the branch, updates its skills, and reads back what changed. The
 * sandbox gets no credential but the read token, and that only for the
 * clone, which does not store it where the update could read it.
 */
const updateInSandbox = async (
  sandbox: SessionSandbox,
  { owner, repo, branch }: SkillsUpdateTarget,
  readToken: string | undefined
): Promise<SandboxUpdateResult> => {
  const worktree = `${sandbox.worktree}/repository`;

  const clone = await sandbox.run({
    args: [
      ...readTokenOptions(readToken),
      "clone",
      "--depth=1",
      "--single-branch",
      `--branch=${branch}`,
      `https://github.com/${owner}/${repo}.git`,
      worktree,
    ],
    cmd: "git",
    // Fail rather than wait for a password.
    env: { GIT_TERMINAL_PROMPT: "0" },
    timeoutMs: CLONE_TIMEOUT_MS,
  });

  if (clone.exitCode !== 0) {
    return {
      exitCode: clone.exitCode,
      output: tail(clone.stderr),
      status: "failed",
      step: "clone",
    };
  }

  const head = await git(sandbox, worktree, "rev-parse", "HEAD");
  const baseSha = head.trim();

  const update = await sandbox.run({
    args: UPDATE_ARGS,
    cmd: "npx",
    cwd: worktree,
    env: { CI: "true", NO_COLOR: "1" },
    timeoutMs: UPDATE_TIMEOUT_MS,
  });

  if (update.exitCode !== 0) {
    return {
      exitCode: update.exitCode,
      output: tail(`${update.stdout}${update.stderr}`),
      status: "failed",
      step: "update",
    };
  }

  const changes = await stageChanges(sandbox, worktree);

  const files = parseStagedFiles(
    await git(sandbox, worktree, "ls-files", "--stage", "-z")
  );

  const wanted = [
    ...new Set(
      changes
        .filter(({ path }) => isAgentSkillsPath(path))
        .flatMap(({ before, after, path }) => [
          ...(after === undefined ? [] : [after.sha]),
          // The lock file's old version tells which skills changed.
          ...(path === SKILLS_LOCK_FILE && before !== undefined
            ? [before.sha]
            : []),
        ])
    ),
  ];

  const blobs = await readBlobs(sandbox, worktree, wanted);

  return { baseSha, blobs, changes, files, status: "updated" };
};

const commitMessage = (skills: readonly SkillChange[]) =>
  [
    TITLE,
    "",
    ...(skills.length === 0
      ? ["Refresh the vendored agent skills."]
      : skills.map(
          ({ change, name, source }) => `- ${name} (${source}): ${change}`
        )),
  ].join("\n");

const pullRequestBody = (
  skills: readonly SkillChange[],
  paths: readonly string[]
) =>
  [
    "## Summary",
    "",
    `\`npx ${UPDATE_ARGS.join(" ")}\` updated the agent skills vendored in this repository from their sources:`,
    "",
    ...(skills.length === 0
      ? [
          `- ${paths.length} files changed, and no entry of \`${SKILLS_LOCK_FILE}\` did.`,
        ]
      : [
          "| Skill | Source | Change |",
          "| --- | --- | --- |",
          ...skills.map(
            ({ change, name, source }) =>
              `| \`${name}\` | \`${source}\` | ${change} |`
          ),
        ]),
    "",
    "## Review",
    "",
    "A skill is instructions that coding agents follow in this repository. Read the changes to them before merging, as you would a change to `AGENTS.md`: an update can change what an agent does, which commands it runs, and which sources it trusts.",
    "",
    `Chachamaru ran the update in an isolated sandbox and committed only its changes under \`.agents/skills/\`, \`.claude/skills/\`, and \`${SKILLS_LOCK_FILE}\`. It neither approves nor merges this pull request, and it updates the branch when the skills change upstream again.`,
  ].join("\n");

const decode = (blob: Buffer | undefined) => blob?.toString("utf-8");

const skillFilesOf = (entries: Iterable<readonly [string, GitFile]>) =>
  new Map([...entries].filter(([path]) => isAgentSkillsPath(path)));

/**
 * Whether a commit holds the same files under the skill paths as the update
 * does, whatever else differs, such as the base it started from.
 */
const holdsUpdate = (
  commitFiles: readonly TreeFile[],
  updated: ReadonlyMap<string, GitFile>
) =>
  isDeepStrictEqual(
    skillFilesOf(
      commitFiles.map(({ path, mode, sha }) => [path, { mode, sha }] as const)
    ),
    skillFilesOf(updated)
  );

/**
 * Decides whether a repository's skills can be updated: its default branch
 * has a `skills-lock.json`. Returns `undefined` when it has none.
 */
export const planSkillsUpdate = async (
  octokit: Octokit,
  { owner, repo }: { owner: string; repo: string }
): Promise<SkillsUpdateTarget | undefined> => {
  const { data: repository } = await octokit.rest.repos.get({ owner, repo });
  const branch = repository.default_branch;

  const lockFile = await readOptionalRepositoryFile(octokit, {
    path: SKILLS_LOCK_FILE,
    ref: branch,
    owner,
    repo,
  });

  return lockFile === undefined
    ? undefined
    : { private: repository.private, branch, owner, repo };
};

/**
 * Runs `npx skills update` on the default branch of a planned repository, in
 * a sandbox, since the update runs code and writes files that come from the
 * skills' sources. It commits the changes under the skill paths to
 * {@link SKILLS_UPDATE_BRANCH} and opens a pull request, which a maintainer
 * reviews: the bot does not approve it.
 *
 * Running it again changes nothing while the open pull request holds the
 * same skill files, even once the default branch moved on.
 */
export const updateAgentSkills = async (
  sandbox: SessionSandbox,
  target: SkillsUpdateTarget,
  { octokit, createReadToken, dryRun = false }: UpdateAgentSkillsOptions
): Promise<UpdateAgentSkillsResult> => {
  const { owner, repo, branch } = target;
  const readToken = target.private ? await createReadToken() : undefined;
  const update = await updateInSandbox(sandbox, target, readToken);

  if (update.status === "failed") {
    return update;
  }

  const { baseSha, blobs, changes, files: updatedFiles } = update;
  const committed = changes.filter(({ path }) => isAgentSkillsPath(path));

  const ignoredPaths = changes
    .filter(({ path }) => !isAgentSkillsPath(path))
    .map(({ path }) => path);

  if (committed.length === 0) {
    return { baseSha, ignoredPaths, status: "unchanged" };
  }

  const lockChange = committed.find(({ path }) => path === SKILLS_LOCK_FILE);

  const readSide = (side: { sha: string } | undefined) =>
    decode(side === undefined ? undefined : blobs.get(side.sha));

  const skills =
    lockChange === undefined
      ? []
      : diffSkillsLocks(
          readSide(lockChange.before),
          readSide(lockChange.after)
        );

  const paths = committed.map(({ path }) => path);
  const plan = { baseSha, ignoredPaths, paths, skills };

  if (dryRun) {
    return { ...plan, status: "planned" };
  }

  const ensureUpdatePullRequest = () =>
    ensurePullRequest(octokit, {
      base: branch,
      body: pullRequestBody(skills, paths),
      head: SKILLS_UPDATE_BRANCH,
      title: TITLE,
      owner,
      repo,
    });

  const {
    data: [open],
  } = await octokit.rest.pulls.list({
    base: branch,
    head: `${owner}:${SKILLS_UPDATE_BRANCH}`,
    per_page: 1,
    state: "open",
    owner,
    repo,
  });

  if (
    open !== undefined &&
    holdsUpdate(
      await listCommitFiles(octokit, { owner, repo, sha: open.head.sha }),
      updatedFiles
    )
  ) {
    return {
      ...plan,
      committed: false,
      pullRequest: await ensureUpdatePullRequest(),
      status: "pull-request",
    };
  }

  const contentOf = ({ after, path }: GitFileChange) => {
    if (after === undefined) {
      return null;
    }

    const content = blobs.get(after.sha);

    if (content === undefined) {
      throw new Error(`The sandbox did not return ${path}`);
    }

    return content;
  };

  await commitToBranch(octokit, {
    branch: SKILLS_UPDATE_BRANCH,
    files: Object.fromEntries(
      committed.map((change) => [change.path, contentOf(change)])
    ),
    message: commitMessage(skills),
    modes: Object.fromEntries(
      committed.flatMap(({ after, path }) =>
        after === undefined ? [] : [[path, after.mode]]
      )
    ),
    baseSha,
    owner,
    repo,
  });

  return {
    ...plan,
    committed: true,
    pullRequest: await ensureUpdatePullRequest(),
    status: "pull-request",
  };
};

/** The fields of a result to log, without file contents. */
export const summarizeSkillsUpdateResult = (
  result: UpdateAgentSkillsResult
): LogFields => ({
  baseSha: "baseSha" in result ? result.baseSha : undefined,
  committed: result.status === "pull-request" ? result.committed : undefined,
  exitCode: result.status === "failed" ? result.exitCode : undefined,
  ignoredPaths: "ignoredPaths" in result ? result.ignoredPaths : undefined,
  output: result.status === "failed" ? result.output : undefined,
  paths: "paths" in result ? result.paths : undefined,
  pullRequest:
    result.status === "pull-request" ? result.pullRequest.number : undefined,
  pullRequestCreated:
    result.status === "pull-request" ? result.pullRequest.created : undefined,
  skills:
    "skills" in result
      ? result.skills.map(({ change, name }) => `${name} (${change})`)
      : undefined,
  status: result.status,
  step: result.status === "failed" ? result.step : undefined,
});

const jobLog = (
  log: Log,
  {
    installationId,
    owner,
    repo,
  }: { installationId: number; owner: string; repo: string },
  dryRun: boolean
) =>
  withFields(log, {
    installation: installationId,
    job: "update-agent-skills",
    modelInvoked: false,
    dryRun,
    owner,
    repo,
  });

export interface SkillsUpdateSessionOptions extends SessionOptions {
  /** Replaced in tests. */
  update?: typeof updateAgentSkills;
}

/**
 * What the session of a skills update does: runs {@link updateAgentSkills}
 * and logs the outcome or the failure. It does not throw.
 */
export const updateAgentSkillsAndLog = async (
  target: SkillsUpdateSessionTarget,
  {
    app,
    openSandbox,
    dryRun,
    log,
    update = updateAgentSkills,
  }: SkillsUpdateSessionOptions
): Promise<void> => {
  const updateLog = jobLog(log, target, dryRun);

  try {
    const { app: connected, octokit } = await connect(app, target);

    const result = await update(await openSandbox(), target, {
      createReadToken: () => createRepositoryReadToken(connected, target),
      dryRun,
      octokit,
    });

    if (result.status === "failed") {
      updateLog(
        "warn",
        "Agent skills update failed in the sandbox; the repository is left as it is",
        summarizeSkillsUpdateResult(result)
      );
    } else {
      updateLog(
        "info",
        "Agent skills checked",
        summarizeSkillsUpdateResult(result)
      );
    }
  } catch (error) {
    updateLog(
      "error",
      "Agent skills update failed",
      loggableFailure.safeParse(error).data
    );
  }
};

export interface StartSkillsUpdatesOptions {
  app: GitHubApp;
  log: Log;
  dryRun: boolean;
  /** Starts the session that updates a repository's skills. */
  start: StartSkillsUpdate;
  /** Replaced in tests. */
  plan?: typeof planSkillsUpdate;
}

/**
 * Starts the skills update of every unarchived repository the App is
 * installed on that has a `skills-lock.json`, in a session each. A
 * repository that fails is logged, and the others still start.
 */
export const startSkillsUpdatesEverywhere = async ({
  app,
  log,
  dryRun,
  start,
  plan = planSkillsUpdate,
}: StartSkillsUpdatesOptions): Promise<void> => {
  const repositories = await listAppRepositories(app);

  await Promise.all(
    repositories
      .filter(({ archived }) => !archived)
      .map(async ({ installationId, owner, repo }) => {
        const repositoryLog = jobLog(
          log,
          { installationId, owner, repo },
          dryRun
        );

        try {
          const target = await plan(
            await app.getInstallationOctokit(installationId),
            { owner, repo }
          );

          if (target === undefined) {
            repositoryLog("info", "Agent skills checked", {
              status: "no-lock-file",
            });

            return;
          }

          repositoryLog("info", "Agent skills update started", {
            session: await start({ ...target, installationId }),
          });
        } catch (error) {
          repositoryLog(
            "error",
            "Agent skills update failed",
            loggableFailure.safeParse(error).data
          );
        }
      })
  );
};
