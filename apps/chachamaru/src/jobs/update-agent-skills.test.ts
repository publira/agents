import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { createGitHubClient } from "@publira/github";
import type { GitHubApp } from "@publira/github";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Log } from "#runtime/log.ts";
import type { SandboxCommand, SessionSandbox } from "#sandbox/session.ts";

import {
  planSkillsUpdate,
  SKILLS_UPDATE_BRANCH,
  SKILLS_VERSION,
  startSkillsUpdatesEverywhere,
  updateAgentSkills,
  updateAgentSkillsAndLog,
} from "./update-agent-skills.ts";
import type {
  StartSkillsUpdate,
  UpdateAgentSkillsResult,
} from "./update-agent-skills.ts";

// The directory npm takes for its project in the sandbox.
const SANDBOX_NPM_PREFIX = "/tmp";

const lockFile = (hashes: Record<string, string>) =>
  `${JSON.stringify(
    {
      skills: Object.fromEntries(
        Object.entries(hashes).map(([name, computedHash]) => [
          name,
          {
            computedHash,
            skillPath: `skills/${name}/SKILL.md`,
            source: `publira/${name}`,
            sourceType: "github",
          },
        ])
      ),
      version: 1,
    },
    null,
    2
  )}\n`;

// Bytes that are not UTF-8, as in a font a skill ships.
const FONT = Buffer.from([0x00, 0x01, 0xff, 0xfe, 0x0a]);

const runGit = (cwd: string, ...args: string[]) => {
  const result = spawnSync("git", args, { cwd, encoding: "utf-8" });

  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  }

  return result.stdout.trim();
};

const write = (root: string, file: string, content: string | Buffer) => {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), content);
};

const commitAll = (root: string, message: string) => {
  runGit(root, "add", "--all");
  runGit(
    root,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "--quiet",
    `--message=${message}`
  );

  return runGit(root, "rev-parse", "HEAD");
};

/**
 * What the skills CLI does to the fixture: it updates one skill and its lock
 * entry, adds a skill with an executable script and a link to it, and removes
 * the font. It also writes a file outside the skill paths.
 */
const applyUpdate = (root: string) => {
  write(root, ".agents/skills/ultracite/SKILL.md", "# Ultracite\n\nv2\n");
  write(root, ".agents/skills/canvas/render.sh", "#!/bin/sh\n");
  chmodSync(path.join(root, ".agents/skills/canvas/render.sh"), 0o755);
  symlinkSync(
    "../../.agents/skills/canvas",
    path.join(root, ".claude/skills/canvas")
  );
  rmSync(path.join(root, ".agents/skills/fonts"), { recursive: true });
  write(root, "skills-lock.json", lockFile({ canvas: "c1", ultracite: "u2" }));
  write(root, "skills/canvas/SKILL.md", "# Canvas\n");
};

interface Fixture {
  /** The origin the sandbox clones, standing in for GitHub. */
  origin: string;
  baseSha: string;
}

/** A repository with vendored skills, one of them linked into `.claude`. */
const createFixture = (root: string): Fixture => {
  const origin = path.join(root, "origin");
  mkdirSync(origin);
  runGit(origin, "init", "--quiet", "--initial-branch=main");
  write(origin, "README.md", "# Publira\n");
  write(origin, ".agents/skills/ultracite/SKILL.md", "# Ultracite\n\nv1\n");
  write(origin, ".agents/skills/fonts/Serif.ttf", FONT);
  mkdirSync(path.join(origin, ".claude/skills"), { recursive: true });
  symlinkSync(
    "../../.agents/skills/ultracite",
    path.join(origin, ".claude/skills/ultracite")
  );
  write(origin, "skills-lock.json", lockFile({ ultracite: "u1" }));

  return { baseSha: commitAll(origin, "Initial commit"), origin };
};

/** The tree GitHub would list for the update committed on `baseSha`. */
const updatedTree = (root: string, origin: string) => {
  const clone = path.join(root, "updated");
  runGit(root, "clone", "--quiet", origin, clone);
  applyUpdate(clone);
  rmSync(path.join(clone, "skills"), { recursive: true });
  commitAll(clone, "Update");

  return runGit(clone, "ls-tree", "-r", "--full-tree", "HEAD")
    .split("\n")
    .map((line) => {
      const [meta = "", file] = line.split("\t");
      const [mode, type, sha] = meta.split(" ");

      return { path: file, mode, sha, type };
    });
};

// A project that asks for a Node.js version no machine running this has.
const MISMATCHED_MANIFEST = `${JSON.stringify(
  {
    devEngines: {
      runtime: { name: "node", onFail: "download", version: "0.0.1" },
    },
    name: "publira",
    private: true,
  },
  null,
  2
)}\n`;

/**
 * A package in place of the skills CLI, which updates one skill of the
 * project in its working directory and records its arguments there.
 */
const createSkillsCli = (root: string) => {
  const cli = path.join(root, "skills-cli");

  write(
    cli,
    "package.json",
    JSON.stringify({ bin: "cli.mjs", name: "skills", version: "0.0.0" })
  );
  write(
    cli,
    "cli.mjs",
    `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
writeFileSync(".agents/skills/ultracite/SKILL.md", "# Ultracite\\n\\nv2\\n");
writeFileSync("skills-lock.json", ${JSON.stringify(lockFile({ ultracite: "u2" }))});
writeFileSync("cli-args.json", JSON.stringify(process.argv.slice(2)));
`
  );
  chmodSync(path.join(cli, "cli.mjs"), 0o755);

  return cli;
};

/**
 * Runs the real `npx` offline, with a cache under `root` and without the npm
 * settings of this machine, such as a prefix or a flag that skips npm's
 * engine checks. It runs on the Node.js of this process: a `node` on the PATH
 * may be a version manager's, which picks a version from the `devEngines` of
 * the working directory before npm can check them.
 */
const runNpx = (root: string, cwd: string, args: readonly string[]) => {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^npm_/iu.test(name))
  );

  const result = spawnSync("npx", args, {
    env: {
      ...env,
      HOME: root,
      PATH: [path.dirname(process.execPath), process.env.PATH].join(
        path.delimiter
      ),
      npm_config_cache: path.join(root, "npm-cache"),
      npm_config_offline: "true",
    },
    encoding: "utf-8",
    cwd,
  });

  return { exitCode: result.status ?? 1, stderr: result.stderr };
};

interface LocalSandboxOptions {
  root: string;
  origin: string;
  /** Replaces the skills CLI. */
  update?: (
    worktree: string,
    command: SandboxCommand
  ) => { exitCode: number; stderr?: string };
  cloneExitCode?: number;
}

/**
 * A sandbox that runs the job's commands on this machine, in a directory of
 * its own: the clone reads the local origin, and the skills CLI is replaced.
 */
const localSandbox = ({
  root,
  origin,
  update = (worktree) => {
    applyUpdate(worktree);

    return { exitCode: 0 };
  },
  cloneExitCode = 0,
}: LocalSandboxOptions) => {
  const workspace = path.join(root, "sandbox");
  const worktree = path.join(workspace, "repository");
  const commands: SandboxCommand[] = [];
  mkdirSync(workspace);

  const sandbox: SessionSandbox = {
    denyNetwork: () => Promise.reject(new Error("The update needs it")),
    run(command) {
      commands.push(command);
      const { args = [] } = command;

      if (command.cmd === "npx") {
        return Promise.resolve({
          stderr: "",
          stdout: "",
          ...update(worktree, command),
        });
      }

      if (command.cmd === "git" && args.includes("clone")) {
        if (cloneExitCode !== 0) {
          return Promise.resolve({
            exitCode: cloneExitCode,
            stderr: "fatal: repository not found",
            stdout: "",
          });
        }

        const cloneArgs = args.map((arg) =>
          arg.startsWith("https://github.com/") ? `file://${origin}` : arg
        );

        const result = spawnSync("git", cloneArgs, { encoding: "utf-8" });

        return Promise.resolve({
          exitCode: result.status ?? 1,
          stderr: result.stderr,
          stdout: result.stdout,
        });
      }

      const result = spawnSync(command.cmd, args, {
        cwd: command.cwd,
        encoding: "utf-8",
        env: { ...process.env, ...command.env },
        maxBuffer: 64 * 1024 * 1024,
      });

      return Promise.resolve({
        exitCode: result.status ?? 1,
        stderr: result.stderr,
        stdout: result.stdout,
      });
    },
    worktree: workspace,
  };

  return { commands, sandbox, worktree };
};

const repository = "/repos/publira/publira";

interface GitHubOptions {
  private?: boolean;
  /** The lock file on the default branch; `null` for none. */
  lock?: string | null;
  /** The tree of the open update pull request's head. */
  openPullRequestTree?: ReturnType<typeof updatedTree>;
}

// Answers the GitHub API and records the writes.
const fakeGitHub = ({
  private: isPrivate = false,
  lock = lockFile({ ultracite: "u1" }),
  openPullRequestTree,
}: GitHubOptions = {}) => {
  const writes: { route: string; body: unknown }[] = [];

  const fetchImpl = vi.fn<typeof fetch>((input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const route = `${method} ${decodeURIComponent(url.pathname)}`;

    if (method !== "GET") {
      writes.push({ body: JSON.parse(String(init?.body)), route });
    }

    if (route === `GET ${repository}`) {
      return Promise.resolve(
        Response.json({ default_branch: "main", private: isPrivate })
      );
    }

    if (route === `GET ${repository}/contents/skills-lock.json`) {
      return Promise.resolve(
        lock === null || url.searchParams.get("ref") !== "main"
          ? Response.json({ message: "Not Found" }, { status: 404 })
          : Response.json({
              content: Buffer.from(lock).toString("base64"),
              encoding: "base64",
              type: "file",
            })
      );
    }

    if (route === `GET ${repository}/pulls`) {
      return Promise.resolve(
        Response.json(
          openPullRequestTree === undefined
            ? []
            : [
                {
                  body: "",
                  head: { sha: "pull-head" },
                  html_url: "https://github.com/publira/publira/pull/4000",
                  number: 4000,
                  title: "chore(skills): update agent skills",
                },
              ]
        )
      );
    }

    if (route === `GET ${repository}/git/commits/pull-head`) {
      return Promise.resolve(Response.json({ tree: { sha: "pull-tree" } }));
    }

    if (route === `GET ${repository}/git/trees/pull-tree`) {
      return Promise.resolve(
        Response.json({ tree: openPullRequestTree, truncated: false })
      );
    }

    if (route.startsWith(`GET ${repository}/git/commits/`)) {
      return Promise.resolve(Response.json({ tree: { sha: "base-tree" } }));
    }

    if (route === `GET ${repository}/branches/${SKILLS_UPDATE_BRANCH}`) {
      return Promise.resolve(
        openPullRequestTree === undefined
          ? Response.json({ message: "Branch not found" }, { status: 404 })
          : Response.json({ commit: { sha: "pull-head" } })
      );
    }

    const responses = new Map<string, unknown>([
      [`POST ${repository}/git/blobs`, { sha: "font-blob" }],
      [`POST ${repository}/git/trees`, { sha: "new-tree" }],
      [`POST ${repository}/git/commits`, { sha: "new-commit" }],
      [`POST ${repository}/git/refs`, {}],
      [`PATCH ${repository}/git/refs/heads/${SKILLS_UPDATE_BRANCH}`, {}],
      [
        `POST ${repository}/pulls`,
        {
          html_url: "https://github.com/publira/publira/pull/4001",
          number: 4001,
        },
      ],
      [`PATCH ${repository}/pulls/4000`, {}],
    ]);

    const response = responses.get(route);

    return Promise.resolve(
      response === undefined
        ? Response.json({ message: "Not Found" }, { status: 404 })
        : Response.json(response)
    );
  });

  return {
    octokit: createGitHubClient({ fetch: fetchImpl }),
    writes,
  };
};

const target = {
  branch: "main",
  owner: "publira",
  private: false,
  repo: "publira",
};

// A public repository is cloned without a token.
const createReadToken = () =>
  Promise.reject(new Error("No token for a public one"));

describe(planSkillsUpdate, () => {
  it("reads the default branch of a repository with skills", async () => {
    const { octokit } = fakeGitHub({ private: true });

    await expect(
      planSkillsUpdate(octokit, { owner: "publira", repo: "publira" })
    ).resolves.toStrictEqual({ ...target, private: true });
  });

  it("leaves a repository without skills-lock.json alone", async () => {
    const { octokit } = fakeGitHub({ lock: null });

    await expect(
      planSkillsUpdate(octokit, { owner: "publira", repo: "publira" })
    ).resolves.toBeUndefined();
  });
});

describe(updateAgentSkills, () => {
  let root: string;
  let fixture: Fixture;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "update-agent-skills-"));
    fixture = createFixture(root);
  });

  afterEach(() => {
    rmSync(root, { force: true, recursive: true });
  });

  it("plans the update in a dry run", async () => {
    const github = fakeGitHub();
    const sandbox = localSandbox({ origin: fixture.origin, root });

    await expect(
      updateAgentSkills(sandbox.sandbox, target, {
        createReadToken,
        dryRun: true,
        octokit: github.octokit,
      })
    ).resolves.toStrictEqual({
      baseSha: fixture.baseSha,
      ignoredPaths: ["skills/canvas/SKILL.md"],
      paths: [
        ".agents/skills/canvas/render.sh",
        ".agents/skills/fonts/Serif.ttf",
        ".agents/skills/ultracite/SKILL.md",
        ".claude/skills/canvas",
        "skills-lock.json",
      ],
      skills: [
        { change: "added", name: "canvas", source: "publira/canvas" },
        { change: "updated", name: "ultracite", source: "publira/ultracite" },
      ],
      status: "planned",
    } satisfies UpdateAgentSkillsResult);
    expect(github.writes).toStrictEqual([]);
    expect(sandbox.commands.find(({ cmd }) => cmd === "npx")).toStrictEqual({
      args: [
        "--prefix",
        SANDBOX_NPM_PREFIX,
        "-y",
        `skills@${SKILLS_VERSION}`,
        "update",
        "-p",
        "-y",
      ],
      cmd: "npx",
      cwd: sandbox.worktree,
      env: { CI: "true", NO_COLOR: "1" },
      timeoutMs: 120_000,
    });
  });

  it("commits the skill files with their modes and opens a pull request", async () => {
    const github = fakeGitHub();
    const sandbox = localSandbox({ origin: fixture.origin, root });

    const result = await updateAgentSkills(sandbox.sandbox, target, {
      createReadToken,
      octokit: github.octokit,
    });

    expect(result).toMatchObject({
      committed: true,
      pullRequest: {
        created: true,
        number: 4001,
        url: "https://github.com/publira/publira/pull/4001",
      },
      status: "pull-request",
    });
    expect(github.writes.map(({ route }) => route)).toStrictEqual([
      `POST ${repository}/git/trees`,
      `POST ${repository}/git/commits`,
      `POST ${repository}/git/refs`,
      `POST ${repository}/pulls`,
    ]);

    const body = (route: string) =>
      github.writes.find((entry) => entry.route === route)?.body;

    // Every file the update wrote is text, so all of them go inline.
    expect(body(`POST ${repository}/git/trees`)).toStrictEqual({
      base_tree: "base-tree",
      tree: [
        {
          content: "#!/bin/sh\n",
          mode: "100755",
          path: ".agents/skills/canvas/render.sh",
          type: "blob",
        },
        {
          mode: "100644",
          path: ".agents/skills/fonts/Serif.ttf",
          sha: null,
          type: "blob",
        },
        {
          content: "# Ultracite\n\nv2\n",
          mode: "100644",
          path: ".agents/skills/ultracite/SKILL.md",
          type: "blob",
        },
        {
          content: "../../.agents/skills/canvas",
          mode: "120000",
          path: ".claude/skills/canvas",
          type: "blob",
        },
        {
          content: lockFile({ canvas: "c1", ultracite: "u2" }),
          mode: "100644",
          path: "skills-lock.json",
          type: "blob",
        },
      ],
    });
    expect(body(`POST ${repository}/git/commits`)).toStrictEqual({
      message:
        "chore(skills): update agent skills\n\n- canvas (publira/canvas): added\n- ultracite (publira/ultracite): updated",
      parents: [fixture.baseSha],
      tree: "new-tree",
    });
    expect(body(`POST ${repository}/pulls`)).toMatchObject({
      base: "main",
      body: expect.stringMatching(
        /`npx --prefix \/tmp -y skills@[\d.]+ update -p -y`[\s\S]*\| `canvas` \| `publira\/canvas` \| added \|\n\| `ultracite` \| `publira\/ultracite` \| updated \|/u
      ),
      head: SKILLS_UPDATE_BRANCH,
      title: "chore(skills): update agent skills",
    });
  });

  it("updates a repository whose devEngines the sandbox does not meet", async () => {
    write(fixture.origin, "package.json", MISMATCHED_MANIFEST);
    const baseSha = commitAll(fixture.origin, "Pin a Node.js version");

    const github = fakeGitHub();
    const skillsCli = createSkillsCli(root);
    const unprefixed: ReturnType<typeof runNpx>[] = [];

    const sandbox = localSandbox({
      origin: fixture.origin,
      update: (worktree, { args = [] }) => {
        const npxArgs = args.map((arg) =>
          arg === `skills@${SKILLS_VERSION}` ? `file:${skillsCli}` : arg
        );

        const prefix = npxArgs.indexOf("--prefix");

        // Without the prefix, npm refuses the repository's devEngines.
        unprefixed.push(runNpx(root, worktree, npxArgs.toSpliced(prefix, 2)));

        return runNpx(
          root,
          worktree,
          // The sandbox's /tmp is the directory above the clone here.
          npxArgs.with(prefix + 1, path.dirname(worktree))
        );
      },
      root,
    });

    await expect(
      updateAgentSkills(sandbox.sandbox, target, {
        createReadToken,
        dryRun: true,
        octokit: github.octokit,
      })
    ).resolves.toStrictEqual({
      baseSha,
      // The CLI ran in the clone; what it wrote elsewhere is not committed.
      ignoredPaths: ["cli-args.json"],
      paths: [".agents/skills/ultracite/SKILL.md", "skills-lock.json"],
      skills: [
        { change: "updated", name: "ultracite", source: "publira/ultracite" },
      ],
      status: "planned",
    } satisfies UpdateAgentSkillsResult);
    expect(unprefixed).toStrictEqual([
      { exitCode: 1, stderr: expect.stringContaining("EBADDEVENGINES") },
    ]);
    expect(
      JSON.parse(
        readFileSync(path.join(sandbox.worktree, "cli-args.json"), "utf-8")
      )
    ).toStrictEqual(["update", "-p", "-y"]);
  }, 60_000);

  it("uploads a binary file the update writes", async () => {
    const github = fakeGitHub();

    const sandbox = localSandbox({
      origin: fixture.origin,
      update: (worktree) => {
        write(worktree, ".agents/skills/fonts/Serif.ttf", Buffer.from([0xff]));

        return { exitCode: 0 };
      },
      root,
    });

    await updateAgentSkills(sandbox.sandbox, target, {
      createReadToken,
      octokit: github.octokit,
    });

    const body = (route: string) =>
      github.writes.find((entry) => entry.route === route)?.body;

    expect(body(`POST ${repository}/git/blobs`)).toStrictEqual({
      content: Buffer.from([0xff]).toString("base64"),
      encoding: "base64",
    });
    expect(body(`POST ${repository}/git/trees`)).toStrictEqual({
      base_tree: "base-tree",
      tree: [
        {
          mode: "100644",
          path: ".agents/skills/fonts/Serif.ttf",
          sha: "font-blob",
          type: "blob",
        },
      ],
    });
  });

  it("leaves an open pull request that holds the same skill files", async () => {
    const github = fakeGitHub({
      openPullRequestTree: updatedTree(root, fixture.origin),
    });

    const sandbox = localSandbox({ origin: fixture.origin, root });

    await expect(
      updateAgentSkills(sandbox.sandbox, target, {
        createReadToken,
        octokit: github.octokit,
      })
    ).resolves.toMatchObject({
      committed: false,
      pullRequest: { created: false, number: 4000 },
      status: "pull-request",
    });
    // Only the pull request's body is restored.
    expect(github.writes.map(({ route }) => route)).toStrictEqual([
      `PATCH ${repository}/pulls/4000`,
    ]);
  });

  it("moves the branch when the skills changed again upstream", async () => {
    const tree = updatedTree(root, fixture.origin).map((entry) =>
      entry.path === "skills-lock.json"
        ? { ...entry, sha: "0".repeat(40) }
        : entry
    );

    const github = fakeGitHub({ openPullRequestTree: tree });
    const sandbox = localSandbox({ origin: fixture.origin, root });

    await expect(
      updateAgentSkills(sandbox.sandbox, target, {
        createReadToken,
        octokit: github.octokit,
      })
    ).resolves.toMatchObject({ committed: true, status: "pull-request" });
    expect(github.writes.map(({ route }) => route)).toContain(
      `PATCH ${repository}/git/refs/heads/${SKILLS_UPDATE_BRANCH}`
    );
  });

  it("writes nothing when only paths outside the skills changed", async () => {
    const github = fakeGitHub();

    const sandbox = localSandbox({
      origin: fixture.origin,
      update: (worktree) => {
        write(worktree, "skills/canvas/SKILL.md", "# Canvas\n");

        return { exitCode: 0 };
      },
      root,
    });

    await expect(
      updateAgentSkills(sandbox.sandbox, target, {
        createReadToken,
        octokit: github.octokit,
      })
    ).resolves.toStrictEqual({
      baseSha: fixture.baseSha,
      ignoredPaths: ["skills/canvas/SKILL.md"],
      status: "unchanged",
    });
    expect(github.writes).toStrictEqual([]);
  });

  it("leaves the repository alone when the clone fails", async () => {
    const github = fakeGitHub();

    const sandbox = localSandbox({
      cloneExitCode: 128,
      origin: fixture.origin,
      root,
    });

    await expect(
      updateAgentSkills(sandbox.sandbox, target, {
        createReadToken,
        octokit: github.octokit,
      })
    ).resolves.toStrictEqual({
      exitCode: 128,
      output: "fatal: repository not found",
      status: "failed",
      step: "clone",
    });
    expect(github.writes).toStrictEqual([]);
  });

  it("leaves the repository alone when the update fails", async () => {
    const github = fakeGitHub();

    const sandbox = localSandbox({
      origin: fixture.origin,
      update: () => ({ exitCode: 1, stderr: "Failed to fetch skill" }),
      root,
    });

    await expect(
      updateAgentSkills(sandbox.sandbox, target, {
        createReadToken,
        octokit: github.octokit,
      })
    ).resolves.toStrictEqual({
      exitCode: 1,
      output: "Failed to fetch skill",
      status: "failed",
      step: "update",
    });
    expect(github.writes).toStrictEqual([]);
  });

  it("clones a private repository with a read token it does not store", async () => {
    const github = fakeGitHub();
    const sandbox = localSandbox({ origin: fixture.origin, root });

    await updateAgentSkills(
      sandbox.sandbox,
      { ...target, private: true },
      {
        createReadToken: () => Promise.resolve("ghs_read"),
        dryRun: true,
        octokit: github.octokit,
      }
    );

    const header = `Authorization: Basic ${Buffer.from("x-access-token:ghs_read").toString("base64")}`;

    expect(sandbox.commands[0]?.args).toStrictEqual([
      "-c",
      `http.extraHeader=${header}`,
      "clone",
      "--depth=1",
      "--single-branch",
      "--branch=main",
      "https://github.com/publira/publira.git",
      sandbox.worktree,
    ]);
    // The update, which runs after the clone, cannot read the token back.
    expect(
      readFileSync(path.join(sandbox.worktree, ".git/config"), "utf-8")
    ).not.toMatch(/ghs_read|extraheader|Authorization/iu);
  });

  it("clones a public repository anonymously", async () => {
    const github = fakeGitHub();
    const sandbox = localSandbox({ origin: fixture.origin, root });

    const readToken = vi.fn<() => Promise<string>>(() =>
      Promise.resolve("ghs_read")
    );

    await updateAgentSkills(sandbox.sandbox, target, {
      createReadToken: readToken,
      dryRun: true,
      octokit: github.octokit,
    });

    expect(readToken).not.toHaveBeenCalled();
    expect(sandbox.commands[0]?.args?.[0]).toBe("clone");
  });

  it("runs nothing when the read token cannot be created", async () => {
    const github = fakeGitHub();
    const sandbox = localSandbox({ origin: fixture.origin, root });

    await expect(
      updateAgentSkills(
        sandbox.sandbox,
        { ...target, private: true },
        {
          createReadToken: () => Promise.reject(new Error("Bad credentials")),
          octokit: github.octokit,
        }
      )
    ).rejects.toThrow("Bad credentials");
    expect(sandbox.commands).toStrictEqual([]);
  });
});

const unusedClient = createGitHubClient({
  fetch: () => Promise.reject(new Error("unused")),
});

const common = {
  dryRun: true,
  installation: 7,
  job: "update-agent-skills",
  modelInvoked: false,
  owner: "publira",
};

describe(updateAgentSkillsAndLog, () => {
  const app: GitHubApp = {
    getBotLogin: () => Promise.resolve("chachamaru-bot[bot]"),
    getInstallationOctokit: () => Promise.resolve(unusedClient),
    getRepositoryOctokit: () => Promise.reject(new Error("unused")),
    octokit: unusedClient,
  };

  const sandbox: SessionSandbox = {
    denyNetwork: () => Promise.reject(new Error("unused")),
    run: () => Promise.reject(new Error("unused")),
    worktree: "/workspace",
  };

  const runSession = async (
    update: typeof updateAgentSkills,
    configured: GitHubApp | undefined = app
  ) => {
    const log = vi.fn<Log>();

    await updateAgentSkillsAndLog(
      { ...target, installationId: 7 },
      {
        app: configured,
        dryRun: true,
        openSandbox: () => Promise.resolve(sandbox),
        log,
        update,
      }
    );

    return log;
  };

  it("updates the skills in the session's sandbox and logs the outcome", async () => {
    const update = vi.fn<typeof updateAgentSkills>(() =>
      Promise.resolve({
        baseSha: "base",
        ignoredPaths: [],
        status: "unchanged",
      })
    );

    const log = await runSession(update);

    expect(update).toHaveBeenCalledExactlyOnceWith(
      sandbox,
      expect.objectContaining(target),
      expect.objectContaining({ dryRun: true, octokit: unusedClient })
    );
    expect(log).toHaveBeenCalledExactlyOnceWith(
      "info",
      "Agent skills checked",
      expect.objectContaining({
        ...common,
        repo: "publira",
        status: "unchanged",
      })
    );
  });

  it("warns of an update that failed in the sandbox", async () => {
    const log = await runSession(() =>
      Promise.resolve({
        exitCode: 1,
        output: "Failed to fetch skill",
        status: "failed",
        step: "update",
      })
    );

    expect(log).toHaveBeenCalledExactlyOnceWith(
      "warn",
      "Agent skills update failed in the sandbox; the repository is left as it is",
      expect.objectContaining({
        ...common,
        exitCode: 1,
        output: "Failed to fetch skill",
        step: "update",
      })
    );
  });

  it("logs an update that threw", async () => {
    const log = await runSession(() =>
      Promise.reject(new Error("GitHub is down"))
    );

    expect(log).toHaveBeenCalledExactlyOnceWith(
      "error",
      "Agent skills update failed",
      expect.objectContaining({ ...common, error: "GitHub is down" })
    );
  });
});

describe(startSkillsUpdatesEverywhere, () => {
  const installationRepositories = [
    { archived: false, default_branch: "main", name: "publira" },
    { archived: true, default_branch: "main", name: "old-site" },
    { archived: false, default_branch: "main", name: "website" },
    { archived: false, default_branch: "main", name: "agents" },
  ].map((data) => ({ ...data, owner: { login: "publira" } }));

  const appFetch = vi.fn<typeof fetch>((input) => {
    const url = new URL(String(input));

    const response = Response.json(
      url.pathname === "/app/installations"
        ? [{ id: 7, suspended_at: null }]
        : {
            repositories: installationRepositories,
            total_count: installationRepositories.length,
          }
    );

    // The pagination plugin reads the URL of a fetched response.
    Object.defineProperty(response, "url", { value: url.href });

    return Promise.resolve(response);
  });

  const octokit = createGitHubClient({ fetch: appFetch });

  const app: GitHubApp = {
    getBotLogin: () => Promise.reject(new Error("unused")),
    getInstallationOctokit: () => Promise.resolve(octokit),
    getRepositoryOctokit: () => Promise.reject(new Error("unused")),
    octokit,
  };

  it("starts a session for each unarchived repository with skills", async () => {
    const log = vi.fn<Log>();
    const start = vi.fn<StartSkillsUpdate>(() => Promise.resolve("session-1"));

    await startSkillsUpdatesEverywhere({
      plan: (_, { repo }) => {
        if (repo === "agents") {
          return Promise.reject(new Error("GitHub is down"));
        }

        return Promise.resolve(
          repo === "website" ? undefined : { ...target, repo }
        );
      },
      dryRun: true,
      app,
      log,
      start,
    });

    expect(start).toHaveBeenCalledExactlyOnceWith({
      ...target,
      installationId: 7,
    });
    expect(log.mock.calls).toStrictEqual(
      expect.arrayContaining([
        [
          "info",
          "Agent skills update started",
          { ...common, repo: "publira", session: "session-1" },
        ],
        [
          "info",
          "Agent skills checked",
          { ...common, repo: "website", status: "no-lock-file" },
        ],
        [
          "error",
          "Agent skills update failed",
          expect.objectContaining({
            ...common,
            error: "GitHub is down",
            repo: "agents",
          }),
        ],
      ])
    );
    expect(log).toHaveBeenCalledTimes(3);
  });
});
