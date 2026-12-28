import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { createGitHubClient } from "@publira/github";
import {
  LINT_FINDINGS_FIX_COMMIT_SUBJECT,
  LINT_FIX_COMMIT_SUBJECT,
} from "@publira/maintenance-policies";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import type { LintFindingsModelOutcome } from "#ai/lint-findings.ts";
import type { SandboxCommand, SessionSandbox } from "#sandbox/session.ts";

import {
  finishLintFix,
  planLintFix,
  prepareLintFix,
  summarizeLintFixResult,
} from "./apply-lint-fixes.ts";
import type {
  ApplyLintFixesResult,
  LintFixAttempt,
} from "./apply-lint-fixes.ts";

const BOT = "chachamaru-bot[bot]";

const graphqlRequest = z.object({
  query: z.string(),
  variables: z.record(z.string(), z.unknown()),
});

const BRANCH = "renovate/oxc";
const repository = "/repos/publira/comic-viewer";

interface PackageManagerFields {
  devEngines?: {
    packageManager: { name: string; onFail?: string; version?: string };
  };
  packageManager?: string;
}

const manifestWith = (fields: PackageManagerFields) =>
  `${JSON.stringify(
    {
      devDependencies: { ultracite: "7.12.4" },
      name: "comic-viewer",
      private: true,
      ...fields,
    },
    null,
    2
  )}\n`;

const manifest = (packageManager: string) => manifestWith({ packageManager });

// Stands in for ultracite. `check` fails on a Markdown or JSON file Git
// tracks that has trailing whitespace, which `fix` removes, and on a
// `debugger` statement, which `fix` leaves; then `fix` exits with 1, as
// ultracite does when findings remain. Both write a cache Git does not
// track. \`KILL_ON\` names a command, as \`check\` or its ordinal run, such as
// \`check:2\`, or \`fix\`, during which oxlint aborts: the command prints
// oxlint's panic, then the error ultracite throws as Node.js prints it, with
// a trace longer than the output a result keeps, and exits with 1.
const ULTRACITE = `#!/bin/sh
echo cache > .lint-cache
files=$(git ls-files '*.md' '*.json')
killed() {
  echo "thread 'tokio-rt-worker' (1215) panicked at crates/oxc_allocator/src/pool/fixed_size.rs:112:67:" >&2
  echo "called \\\`Result::unwrap()\\\` on an \\\`Err\\\` value: ()" >&2
  echo "file:///tmp/repository/node_modules/ultracite/dist/index.js:5392" >&2
  echo '      throw new Error(\`\${commandName} was killed by signal \${result.signal ?? "unknown"}\`);' >&2
  echo "" >&2
  echo "Error: Oxlint was killed by signal SIGABRT" >&2
  i=0
  while [ $i -lt 30 ]; do
    echo "    at exitOnCommandFailure (file:///tmp/repository/node_modules/ultracite/dist/index.js:5392:13)" >&2
    i=$((i + 1))
  done
  echo "" >&2
  echo "Node.js v24.22.0" >&2
  exit 1
}
runs=$(( $(cat "$HOME/$1-runs" 2>/dev/null || echo 0) + 1 ))
echo $runs > "$HOME/$1-runs"
case "\${KILL_ON:-}" in
  "$1"|"$1:$runs") killed;;
esac
case "$1" in
  check)
    status=0
    for file in $files; do
      if grep -q ' $' "$file"; then echo "$file: trailing whitespace"; status=1; fi
    done
    if git grep -q debugger; then
      if [ -n "\${COLOR_OUTPUT:-}" ]; then printf '\\033[31mdebugger statement\\033[0m\\n'; else echo "debugger statement"; fi
      status=1
    fi
    exit $status;;
  fix)
    [ -n "\${FIX_EXIT_CODE:-}" ] && exit "$FIX_EXIT_CODE"
    for file in $files; do sed -i 's/ *$//' "$file"; done
    if git grep -q debugger; then exit 1; fi
    exit 0;;
esac
exit 2
`;

// Stand in for pnpm and npm: record the call, install into node_modules,
// and run a binary. pnpm's install can also rewrite a file, as a lifecycle
// script could, and print what it refused.
const PNPM = `#!/bin/sh
echo "pnpm $*" >> "$HOME/calls"
case "$1" in
  install)
    mkdir -p node_modules
    [ -n "\${INSTALL_WRITES:-}" ] && echo "// installed" >> "$INSTALL_WRITES"
    [ -n "\${INSTALL_OUTPUT:-}" ] && printf '%s\\n' "$INSTALL_OUTPUT" >&2
    exit "\${INSTALL_EXIT_CODE:-0}";;
  exec) shift; exec "$@";;
esac
exit 2
`;

const NPM = `#!/bin/sh
echo "\${VIA:-}npm $*" >> "$HOME/calls"
case "$1" in
  ci) mkdir -p node_modules; exit "\${INSTALL_EXIT_CODE:-0}";;
  exec) shift 3; exec "$@";;
esac
exit 2
`;

// Stands in for Corepack, which runs the package manager it is given.
const COREPACK = `#!/bin/sh
VIA="corepack " exec "$@"
`;

const runGit = (cwd: string, ...args: string[]) => {
  const result = spawnSync("git", args, { cwd, encoding: "utf-8" });

  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  }

  return result.stdout.trim();
};

const write = (root: string, file: string, content: string) => {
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

interface Fixture {
  /** The origin the sandbox fetches, standing in for GitHub. */
  origin: string;
  /** Renovate's commit, after which the updated formatter fails the check. */
  headSha: string;
  /** The root `package.json` at the head. */
  manifest: string;
}

/**
 * A repository whose README the updated formatter now rejects, and a
 * script that `fix` leaves as it is.
 */
const createFixture = (root: string): Fixture => {
  const origin = path.join(root, "origin");
  mkdirSync(origin);
  runGit(origin, "init", "--quiet", "--initial-branch=main");
  write(origin, ".gitignore", "node_modules/\n");
  write(origin, "package.json", manifest("pnpm@12.10.1"));
  write(origin, "README.md", "# Comic Viewer \n\nReads comics. \n");
  write(origin, "docs/usage.md", "Open a comic.\n");
  write(origin, "src/index.ts", "export const read = () => 1;\n");
  const headSha = commitAll(origin, "chore(deps): update oxc monorepo");

  return { manifest: manifest("pnpm@12.10.1"), headSha, origin };
};

const commitToFixture = (
  fixture: Fixture,
  files: Readonly<Record<string, string>>
) => {
  for (const [file, content] of Object.entries(files)) {
    write(fixture.origin, file, content);
  }

  fixture.headSha = commitAll(fixture.origin, "chore(deps): update oxc");
  fixture.manifest = readFileSync(
    path.join(fixture.origin, "package.json"),
    "utf-8"
  );
};

interface LocalSandboxOptions {
  root: string;
  origin: string;
  fetchExitCode?: number;
  /** Passed to every command, such as an exit code for a stand-in. */
  env?: Readonly<Record<string, string>>;
}

/**
 * A sandbox that runs the job's commands on this machine, in a directory of
 * its own, with a home of its own and the stand-ins for the package managers
 * and ultracite first on its PATH: the fetch reads the local origin.
 */
const localSandbox = ({
  root,
  origin,
  fetchExitCode = 0,
  env = {},
}: LocalSandboxOptions) => {
  const worktree = path.join(root, "sandbox", "repository");
  const home = path.join(root, "sandbox", "home");
  const bin = path.join(root, "sandbox", "bin");
  mkdirSync(home, { recursive: true });
  mkdirSync(bin, { recursive: true });

  for (const [name, script] of Object.entries({
    corepack: COREPACK,
    npm: NPM,
    pnpm: PNPM,
    ultracite: ULTRACITE,
  })) {
    writeFileSync(path.join(bin, name), script);
    chmodSync(path.join(bin, name), 0o755);
  }

  const commands: SandboxCommand[] = [];

  let networkDenied = false;

  const sandbox: SessionSandbox = {
    denyNetwork() {
      networkDenied = true;

      return Promise.resolve();
    },
    run(command) {
      commands.push(command);
      const args = command.args ?? [];

      if (
        command.cmd === "git" &&
        args.includes("fetch") &&
        fetchExitCode !== 0
      ) {
        return Promise.resolve({
          exitCode: fetchExitCode,
          stderr: "fatal: repository not found",
          stdout: "",
        });
      }

      const result = spawnSync(
        command.cmd,
        args.map((arg) =>
          arg.startsWith("https://github.com/") ? `file://${origin}` : arg
        ),
        {
          cwd: command.cwd,
          encoding: "utf-8",
          env: {
            ...process.env,
            HOME: home,
            PATH: `${bin}:${process.env.PATH ?? ""}`,
            ...env,
            ...command.env,
          },
          maxBuffer: 64 * 1024 * 1024,
        }
      );

      return Promise.resolve({
        exitCode: result.status ?? 1,
        stderr: result.stderr,
        stdout: result.stdout,
      });
    },
    worktree,
  };

  return {
    /** The package manager calls, in order. */
    calls: () =>
      readFileSync(path.join(home, "calls"), "utf-8").trim().split("\n"),
    networkDenied: () => networkDenied,
    sandbox,
    commands,
    worktree,
  };
};

interface GitHubOptions {
  fixture: Fixture;
  private?: boolean;
  user?: { login: string; type: string };
  /** The root `package.json` at the head; `null` for none. */
  manifest?: string | null;
  checkRuns?: readonly { name: string; status: string; conclusion: string }[];
  /** The head commit's author and message. */
  headCommit?: { author: string; message: string };
  /** Whether the branch moved, so a fast-forward fails. */
  moved?: boolean;
  /** The bodies of the bot's comments on the pull request. */
  comments?: readonly string[];
  /** Whether GitHub refuses to minimize a comment. */
  minimizeRefused?: boolean;
  /** The head the pull request moves to after the job first reads it. */
  headMovesTo?: string;
}

const file = (content: string) =>
  Response.json({
    content: Buffer.from(content).toString("base64"),
    encoding: "base64",
    type: "file",
  });

const notFound = () => Response.json({ message: "Not Found" }, { status: 404 });

const FAILED_LINT = [
  { conclusion: "failure", name: "Lint", status: "completed" },
];

// Answers the GitHub API and records the writes.
const fakeGitHub = ({
  fixture,
  private: isPrivate = false,
  user = { login: "renovate[bot]", type: "Bot" },
  manifest: rootManifest = fixture.manifest,
  checkRuns = FAILED_LINT,
  headCommit = {
    author: "renovate[bot]",
    message: "chore(deps): update oxc monorepo",
  },
  moved = false,
  comments: initialComments = [],
  minimizeRefused = false,
  headMovesTo,
}: GitHubOptions) => {
  const writes: { route: string; body: unknown }[] = [];
  const reads: string[] = [];

  const comments = initialComments.map((body, index) => ({
    body,
    created_at: "2026-10-10T00:00:00Z",
    id: index + 1,
    user: { login: BOT },
  }));

  // The comments minimized through GraphQL, by ID.
  const minimized = new Set<number>();
  // The pull request's head: the fixture's, until the job's commit or
  // another push moves it.
  let head = fixture.headSha;
  let headReads = 0;

  // GraphQL's list of the comments, oldest first, all on one page, and its
  // mutation that minimizes one.
  const graphql = ({ query, variables }: z.infer<typeof graphqlRequest>) => {
    if (query.includes("minimizeComment")) {
      if (minimizeRefused) {
        return Response.json(
          { message: "Resource not accessible by integration" },
          { status: 403 }
        );
      }

      minimized.add(Number(String(variables.id).slice("IC_".length)));

      return Response.json({ data: { minimizeComment: {} } });
    }

    return Response.json({
      data: {
        repository: {
          issueOrPullRequest: {
            comments: {
              nodes: comments.map(({ body: text, id }) => ({
                author: { __typename: "Bot", login: "chachamaru-bot" },
                body: text,
                fullDatabaseId: String(id),
                id: `IC_${id}`,
                isMinimized: minimized.has(id),
              })),
              pageInfo: { endCursor: null, hasNextPage: false },
            },
          },
        },
      },
    });
  };

  const pullRequest = () => {
    headReads += 1;

    if (headReads > 1 && headMovesTo !== undefined) {
      head = headMovesTo;
    }

    return Response.json({
      base: {
        ref: "main",
        repo: { full_name: "publira/comic-viewer", private: isPrivate },
        sha: "base",
      },
      head: {
        ref: BRANCH,
        repo: { full_name: "publira/comic-viewer" },
        sha: head,
      },
      number: 31,
      state: "open",
      user,
    });
  };

  const updateBranch = () => {
    if (moved) {
      return Response.json(
        { message: "Update is not a fast forward" },
        { status: 422 }
      );
    }

    head = "new-commit";

    return Response.json({});
  };

  const respond = (...[input, init]: Parameters<typeof fetch>) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const route = `${method} ${decodeURIComponent(url.pathname)}`;
    const ref = url.searchParams.get("ref");

    if (method === "GET") {
      reads.push(route);
    } else {
      writes.push({ body: JSON.parse(String(init?.body)), route });
    }

    switch (route) {
      case `GET ${repository}/pulls/31`: {
        return Promise.resolve(pullRequest());
      }

      case `GET ${repository}/contents/package.json`: {
        return Promise.resolve(
          rootManifest === null || ref !== fixture.headSha
            ? notFound()
            : file(rootManifest)
        );
      }

      case `GET ${repository}/commits/${fixture.headSha}/check-runs`: {
        return Promise.resolve(
          Response.json({
            check_runs: checkRuns.map((run) => ({ ...run, app: { id: 1 } })),
            total_count: checkRuns.length,
          })
        );
      }

      case `GET ${repository}/commits/${fixture.headSha}/statuses`: {
        return Promise.resolve(Response.json([]));
      }

      case `GET ${repository}/commits/${fixture.headSha}`: {
        return Promise.resolve(
          Response.json({
            author: { login: headCommit.author },
            commit: { message: headCommit.message },
            sha: fixture.headSha,
          })
        );
      }

      case `GET ${repository}/git/commits/${fixture.headSha}`: {
        return Promise.resolve(Response.json({ tree: { sha: "head-tree" } }));
      }

      case `POST ${repository}/git/trees`: {
        return Promise.resolve(Response.json({ sha: "new-tree" }));
      }

      case `POST ${repository}/git/commits`: {
        return Promise.resolve(Response.json({ sha: "new-commit" }));
      }

      case `PATCH ${repository}/git/refs/heads/${BRANCH}`: {
        return Promise.resolve(updateBranch());
      }

      case `GET ${repository}/issues/31/comments`: {
        return Promise.resolve(Response.json(comments));
      }

      case `POST ${repository}/issues/31/comments`: {
        const comment = {
          body: z
            .object({ body: z.string() })
            .parse(JSON.parse(String(init?.body))).body,
          created_at: "2026-10-10T01:00:00Z",
          id: 100 + comments.length,
          user: { login: BOT },
        };

        comments.push(comment);

        return Promise.resolve(Response.json(comment, { status: 201 }));
      }

      default: {
        return Promise.resolve(notFound());
      }
    }
  };

  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const response =
      new URL(String(input)).pathname === "/graphql"
        ? graphql(graphqlRequest.parse(JSON.parse(String(init?.body))))
        : await respond(input, init);

    // The pagination reads the URL a page came from.
    Object.defineProperty(response, "url", { value: String(input) });

    return response;
  });

  return {
    /** The IDs of the comments minimized, in order. */
    minimized: () => [...minimized],
    octokit: createGitHubClient({ fetch: fetchImpl }),
    reads,
    writes,
  };
};

const location = {
  botLogin: BOT,
  // A public repository is fetched without a token.
  createReadToken: () => Promise.reject(new Error("No token for a public one")),
  owner: "publira",
  pullNumber: 31,
  repo: "comic-viewer",
};

/** A model that works on the findings an attempt leaves it. */
type FindingsModel = (
  attempt: LintFixAttempt
) => Promise<LintFindingsModelOutcome>;

// Runs the lint fix as its session does. Without a model, the head counts as
// one a model tried.
const run = async (
  github: ReturnType<typeof fakeGitHub>,
  { sandbox }: ReturnType<typeof localSandbox>,
  {
    dryRun = false,
    createReadToken = location.createReadToken,
    model,
  }: {
    dryRun?: boolean;
    createReadToken?: () => Promise<string>;
    model?: FindingsModel;
  } = {}
): Promise<ApplyLintFixesResult> => {
  const { octokit } = github;
  const planned = await planLintFix({ ...location, octokit });

  if (planned.status === "settled") {
    return planned.result;
  }

  const target = {
    ...planned.target,
    askModel: planned.target.askModel && model !== undefined,
  };

  const options = { botLogin: BOT, createReadToken, dryRun, octokit };
  const prepared = await prepareLintFix(sandbox, target, options);

  if (prepared.status === "settled" || model === undefined) {
    return prepared.status === "settled"
      ? prepared.result
      : Promise.reject(new Error("No model was to be asked"));
  }

  // The session keeps a copy of the attempt while the model works.
  const attempt = structuredClone(prepared.attempt);

  return finishLintFix(
    sandbox,
    target,
    { attempt, outcome: await model(attempt) },
    options
  );
};

describe(prepareLintFix, () => {
  let root: string;
  let fixture: Fixture;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "apply-lint-fixes-"));
    fixture = createFixture(root);
  });

  afterEach(() => {
    rmSync(root, { force: true, recursive: true });
  });

  it("plans the commit in a dry run", async () => {
    const github = fakeGitHub({ fixture });
    const sandbox = localSandbox({ origin: fixture.origin, root });

    await expect(run(github, sandbox, { dryRun: true })).resolves.toStrictEqual(
      {
        checkPassed: true,
        headSha: fixture.headSha,
        output: undefined,
        paths: ["README.md"],
        status: "would-commit",
      } satisfies ApplyLintFixesResult
    );
    expect(github.writes).toStrictEqual([]);
    expect(sandbox.calls()).toStrictEqual([
      "pnpm install --frozen-lockfile",
      "pnpm exec ultracite check",
      "pnpm exec ultracite fix",
      "pnpm exec ultracite check",
    ]);
  });

  it("commits the fixed files on top of the head", async () => {
    const github = fakeGitHub({ fixture });
    const sandbox = localSandbox({ origin: fixture.origin, root });

    await expect(run(github, sandbox)).resolves.toStrictEqual({
      checkPassed: true,
      commitSha: "new-commit",
      headSha: fixture.headSha,
      outdatedComments: { minimized: 0 },
      output: undefined,
      paths: ["README.md"],
      status: "committed",
    } satisfies ApplyLintFixesResult);

    expect(github.writes).toStrictEqual([
      {
        body: {
          base_tree: "head-tree",
          tree: [
            {
              content: "# Comic Viewer\n\nReads comics.\n",
              mode: "100644",
              path: "README.md",
              type: "blob",
            },
          ],
        },
        route: `POST ${repository}/git/trees`,
      },
      {
        body: {
          message: `${LINT_FIX_COMMIT_SUBJECT}\n\nRan \`ultracite fix\` with pnpm on ${fixture.headSha}.`,
          parents: [fixture.headSha],
          tree: "new-tree",
        },
        route: `POST ${repository}/git/commits`,
      },
      {
        body: { force: false, sha: "new-commit" },
        route: `PATCH ${repository}/git/refs/heads/${BRANCH}`,
      },
    ]);
  });

  it("minimizes its findings comments once the automatic fix passes the check", async () => {
    const github = fakeGitHub({
      comments: [
        "<!-- chachamaru-lint-findings head=earlier -->\nThe check fails.",
      ],
      fixture,
    });

    const sandbox = localSandbox({ origin: fixture.origin, root });

    await expect(run(github, sandbox)).resolves.toMatchObject({
      outdatedComments: { minimized: 1 },
      status: "committed",
    });
    expect(github.minimized()).toStrictEqual([1]);
  });

  it("installs and runs ultracite with npm when the repository names it", async () => {
    commitToFixture(fixture, { "package.json": manifest("npm@12.2.0") });
    const github = fakeGitHub({ fixture });
    const sandbox = localSandbox({ origin: fixture.origin, root });

    await expect(run(github, sandbox, { dryRun: true })).resolves.toMatchObject(
      { paths: ["README.md"], status: "would-commit" }
    );
    expect(sandbox.calls()).toStrictEqual([
      "corepack npm ci",
      "corepack npm exec --no -- ultracite check",
      "corepack npm exec --no -- ultracite fix",
      "corepack npm exec --no -- ultracite check",
    ]);
  });

  it.each([
    [
      { name: "pnpm", onFail: "download", version: "12.31.0" },
      [
        "pnpm install --frozen-lockfile",
        "pnpm exec ultracite check",
        "pnpm exec ultracite fix",
        "pnpm exec ultracite check",
      ],
    ],
    [
      { name: "npm", version: "^12.2.0" },
      [
        "corepack npm ci",
        "corepack npm exec --no -- ultracite check",
        "corepack npm exec --no -- ultracite fix",
        "corepack npm exec --no -- ultracite check",
      ],
    ],
  ])(
    "fixes a repository that declares only devEngines.packageManager %j",
    async (packageManager, calls) => {
      commitToFixture(fixture, {
        "package.json": manifestWith({ devEngines: { packageManager } }),
      });
      const github = fakeGitHub({ fixture });
      const sandbox = localSandbox({ origin: fixture.origin, root });

      await expect(run(github, sandbox)).resolves.toMatchObject({
        checkPassed: true,
        paths: ["README.md"],
        status: "committed",
      });
      expect(sandbox.calls()).toStrictEqual(calls);
    }
  );

  it("commits what it fixed when findings remain, with the check's output", async () => {
    commitToFixture(fixture, {
      "src/index.ts": "export const read = () => {\n  debugger;\n};\n",
    });
    const github = fakeGitHub({ fixture });
    const sandbox = localSandbox({ origin: fixture.origin, root });

    await expect(run(github, sandbox, { dryRun: true })).resolves.toStrictEqual(
      {
        checkPassed: false,
        headSha: fixture.headSha,
        output: "debugger statement\n",
        paths: ["README.md"],
        status: "would-commit",
      } satisfies ApplyLintFixesResult
    );
  });

  it("leaves out the color codes of the check's output", async () => {
    commitToFixture(fixture, {
      "src/index.ts": "export const read = () => {\n  debugger;\n};\n",
    });
    const github = fakeGitHub({ fixture });

    const sandbox = localSandbox({
      env: { COLOR_OUTPUT: "1" },
      origin: fixture.origin,
      root,
    });

    await expect(run(github, sandbox, { dryRun: true })).resolves.toMatchObject(
      { output: "debugger statement\n" }
    );
  });

  it("hands over a head whose findings the fix leaves", async () => {
    commitToFixture(fixture, {
      "README.md": "# Comic Viewer\n",
      "src/index.ts": "export const read = () => {\n  debugger;\n};\n",
    });
    const github = fakeGitHub({ fixture });
    const sandbox = localSandbox({ origin: fixture.origin, root });

    await expect(run(github, sandbox)).resolves.toStrictEqual({
      headSha: fixture.headSha,
      output: "debugger statement\n",
      reason: "the automatic fix changed nothing",
      status: "unfixed",
    } satisfies ApplyLintFixesResult);
    expect(github.writes).toStrictEqual([]);
  });

  it.each([
    ["automatic fix", LINT_FIX_COMMIT_SUBJECT],
    ["commit of a model's fix", LINT_FINDINGS_FIX_COMMIT_SUBJECT],
  ])(
    "hands over a head that is its own %s without starting a sandbox",
    async (_, subject) => {
      const github = fakeGitHub({
        fixture,
        headCommit: { author: BOT, message: `${subject}\n\nRan.` },
      });

      const sandbox = localSandbox({ origin: fixture.origin, root });
      const model = vi.fn<FindingsModel>();

      await expect(run(github, sandbox, { model })).resolves.toStrictEqual({
        headSha: fixture.headSha,
        output: undefined,
        reason: "a check failed on the bot's own fix",
        status: "unfixed",
      } satisfies ApplyLintFixesResult);
      expect(sandbox.commands).toStrictEqual([]);
      expect(model).not.toHaveBeenCalled();
    }
  );

  it("writes nothing when the lint check passes", async () => {
    commitToFixture(fixture, { "README.md": "# Comic Viewer\n" });
    const github = fakeGitHub({ fixture });
    const sandbox = localSandbox({ origin: fixture.origin, root });

    await expect(run(github, sandbox)).resolves.toStrictEqual({
      headSha: fixture.headSha,
      status: "lint-passed",
    });
    expect(sandbox.calls()).toStrictEqual([
      "pnpm install --frozen-lockfile",
      "pnpm exec ultracite check",
    ]);
    expect(github.writes).toStrictEqual([]);
  });

  it("refuses a fix that changes the package.json", async () => {
    commitToFixture(fixture, {
      "package.json": fixture.manifest.replace("{\n", "{ \n"),
    });
    const github = fakeGitHub({ fixture });
    const sandbox = localSandbox({ origin: fixture.origin, root });

    await expect(run(github, sandbox)).resolves.toStrictEqual({
      headSha: fixture.headSha,
      paths: ["README.md", "package.json"],
      reason: "the fix changed files it has no reason to change",
      refusedPaths: ["package.json"],
      status: "refused",
    } satisfies ApplyLintFixesResult);
    expect(github.writes).toStrictEqual([]);
  });

  it("refuses to commit when the install changed files Git tracks", async () => {
    const github = fakeGitHub({ fixture });

    const sandbox = localSandbox({
      env: { INSTALL_WRITES: "src/index.ts" },
      origin: fixture.origin,
      root,
    });

    await expect(run(github, sandbox)).resolves.toStrictEqual({
      headSha: fixture.headSha,
      paths: ["src/index.ts"],
      reason:
        "the install or the check changed files Git tracks before the fix ran",
      refusedPaths: ["src/index.ts"],
      status: "refused",
    } satisfies ApplyLintFixesResult);
    // The fix did not run.
    expect(sandbox.calls()).toStrictEqual([
      "pnpm install --frozen-lockfile",
      "pnpm exec ultracite check",
    ]);
    expect(github.writes).toStrictEqual([]);
  });

  it("leaves a branch that moved to its push", async () => {
    const github = fakeGitHub({ fixture, moved: true });
    const sandbox = localSandbox({ origin: fixture.origin, root });

    await expect(run(github, sandbox)).resolves.toMatchObject({
      paths: ["README.md"],
      status: "head-moved",
    });
  });

  it.each([
    [
      "Renovate did not open the pull request",
      { user: { login: "ykzts", type: "User" } },
    ],
    ["the head has no package.json at its root", { manifest: null }],
    [
      "the root package.json does not depend on ultracite",
      { manifest: '{ "packageManager": "pnpm@12.10.1" }' },
    ],
    [
      "packageManager names yarn@4.9.0, neither pnpm nor npm",
      { manifest: manifest("yarn@4.9.0") },
    ],
    [
      "packageManager names npm@12.2.0, but devEngines.packageManager names pnpm",
      {
        manifest: manifestWith({
          devEngines: { packageManager: { name: "pnpm" } },
          packageManager: "npm@12.2.0",
        }),
      },
    ],
    [
      "no check on the head failed",
      {
        checkRuns: [
          { conclusion: "success", name: "Lint", status: "completed" },
        ],
      },
    ],
    [
      "the checks on the head are still running",
      {
        checkRuns: [{ conclusion: "", name: "Lint", status: "in_progress" }],
      },
    ],
  ])("skips when %s", async (reason, options) => {
    const github = fakeGitHub({ fixture, ...options });
    const sandbox = localSandbox({ origin: fixture.origin, root });

    await expect(run(github, sandbox)).resolves.toStrictEqual({
      headSha: fixture.headSha,
      status: "skipped",
      reason,
    });
    expect(sandbox.commands).toStrictEqual([]);
  });

  it("starts on any failed check, whatever its name", async () => {
    const github = fakeGitHub({
      checkRuns: [
        { conclusion: "success", name: "Lint", status: "completed" },
        { conclusion: "failure", name: "Check", status: "completed" },
        { conclusion: "", name: "Test", status: "in_progress" },
      ],
      fixture,
    });

    const sandbox = localSandbox({ origin: fixture.origin, root });

    await expect(run(github, sandbox, { dryRun: true })).resolves.toMatchObject(
      { status: "would-commit" }
    );
  });

  it.each([
    ["install", { INSTALL_EXIT_CODE: "1" }, 1],
    ["fix", { FIX_EXIT_CODE: "137" }, 137],
  ])(
    "leaves the pull request alone when the %s fails",
    async (step, env, exitCode) => {
      const github = fakeGitHub({ fixture });
      const sandbox = localSandbox({ origin: fixture.origin, env, root });

      await expect(run(github, sandbox)).resolves.toMatchObject({
        headSha: fixture.headSha,
        status: "failed",
        exitCode,
        step,
      });
      expect(github.writes).toStrictEqual([]);
    }
  );

  it("reads the versions pnpm refused for the release age", async () => {
    const github = fakeGitHub({ fixture });

    const sandbox = localSandbox({
      env: {
        INSTALL_EXIT_CODE: "1",
        INSTALL_OUTPUT: [
          "Error: ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION",
          "",
          "  × installing dependencies",
          "  ╰─▶ 1 lockfile entry failed verification:",
          "        playwright@1.64.0 was published at 2026-10-07T18:01:58.238Z, within the",
          "      minimumReleaseAge cutoff (2026-10-07T09:27:38.533Z)",
        ].join("\n"),
      },
      origin: fixture.origin,
      root,
    });

    await expect(run(github, sandbox)).resolves.toMatchObject({
      releaseAge: {
        result: "violations",
        violations: [
          {
            name: "playwright",
            publishedAt: new Date("2026-10-07T18:01:58.238Z"),
            version: "1.64.0",
          },
        ],
      },
      status: "failed",
      step: "install",
    });
    expect(github.writes).toStrictEqual([]);
  });

  it.each([
    ["check", { KILL_ON: "check" }, 1],
    ["fix", { KILL_ON: "fix" }, 2],
    ["check after the fix", { KILL_ON: "check:2" }, 3],
  ])(
    "leaves the pull request alone when a tool is killed during the %s",
    async (_, env, ultraciteRuns) => {
      const github = fakeGitHub({ fixture });
      const sandbox = localSandbox({ origin: fixture.origin, env, root });
      const model = vi.fn<FindingsModel>();

      const result = await run(github, sandbox, { model });

      expect(result).toMatchObject({
        exitCode: 1,
        headSha: fixture.headSha,
        // The output keeps the tool's own message before ultracite's trace,
        // and the end of the trace.
        output: expect.stringMatching(
          /^thread 'tokio-rt-worker' \(1215\) panicked at crates\/oxc_allocator[^]*\n\[\d+ characters left out\]\n[^]*\nNode\.js v24\.22\.0\n$/u
        ),
        reason: "Oxlint was killed by signal SIGABRT",
        status: "failed",
        step: env.KILL_ON.startsWith("check") ? "check" : "fix",
      });
      // Within the limit a log line keeps, the marker aside.
      expect(
        result.status === "failed" ? result.output.length : 0
      ).toBeLessThan(2100);

      expect(model).not.toHaveBeenCalled();
      expect(github.writes).toStrictEqual([]);
      expect(
        sandbox.calls().filter((call) => call.includes("ultracite"))
      ).toHaveLength(ultraciteRuns);
    }
  );

  it("leaves the pull request alone when the fetch fails", async () => {
    const github = fakeGitHub({ fixture });

    const sandbox = localSandbox({
      fetchExitCode: 128,
      origin: fixture.origin,
      root,
    });

    await expect(run(github, sandbox)).resolves.toMatchObject({
      exitCode: 128,
      output: "fatal: repository not found",
      status: "failed",
      step: "fetch",
    });
  });

  it("fetches a private repository with a read token it does not store", async () => {
    const github = fakeGitHub({ fixture, private: true });
    const sandbox = localSandbox({ origin: fixture.origin, root });

    await run(github, sandbox, {
      createReadToken: () => Promise.resolve("read-token"),
      dryRun: true,
    });

    const fetch = sandbox.commands.find(({ args }) => args?.includes("fetch"));

    expect(fetch?.args?.slice(0, 2)).toStrictEqual([
      "-c",
      `http.extraHeader=Authorization: Basic ${Buffer.from("x-access-token:read-token").toString("base64")}`,
    ]);
    expect(
      readFileSync(path.join(sandbox.worktree, ".git/config"), "utf-8")
    ).not.toContain("extraHeader");
    // Nothing but the fetch saw the token.
    expect(
      sandbox.commands.filter((command) =>
        JSON.stringify(command).includes(
          Buffer.from("x-access-token:read-token").toString("base64")
        )
      )
    ).toStrictEqual([fetch]);
  });
});

const MODEL = "provider/model";

// What the stand-in model did, as the session tells it.
const MODEL_RUN = {
  failedCalls: [],
  reply: "Fixed the findings.",
  steps: 2,
  toolCalls: ["write_file"],
};

// The content of src/index.ts that passes the check.
const FIXED_SCRIPT = "export const read = () => 1;\n";

/**
 * A model that writes `files`, by their paths in the repository, and notes
 * whether the sandbox still had the network when it started.
 */
const modelWriting = (
  sandbox: ReturnType<typeof localSandbox>,
  files: Readonly<Record<string, string>>
) => {
  const networkDenied: boolean[] = [];

  const model = vi.fn<FindingsModel>(() => {
    networkDenied.push(sandbox.networkDenied());

    for (const [name, content] of Object.entries(files)) {
      write(sandbox.worktree, name, content);
    }

    return Promise.resolve({
      model: MODEL,
      run: MODEL_RUN,
      status: "finished",
      stopped: false,
    });
  });

  return { model, networkDenied };
};

describe(finishLintFix, () => {
  let root: string;
  let fixture: Fixture;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "apply-lint-fixes-"));
    fixture = createFixture(root);
    // The README the automatic fix fixes, and a statement it leaves.
    commitToFixture(fixture, {
      "src/index.ts": "export const read = () => {\n  debugger;\n};\n",
    });
  });

  afterEach(() => {
    rmSync(root, { force: true, recursive: true });
  });

  const marker = () =>
    `<!-- chachamaru-lint-findings head=${fixture.headSha} -->`;

  it("commits the model's fix with the automatic one, disclosing the model", async () => {
    const github = fakeGitHub({ fixture });
    const sandbox = localSandbox({ origin: fixture.origin, root });

    const { model, networkDenied } = modelWriting(sandbox, {
      "src/index.ts": FIXED_SCRIPT,
    });

    await expect(run(github, sandbox, { model })).resolves.toStrictEqual({
      checkPassed: true,
      commitSha: "new-commit",
      findings: {
        checkPassed: true,
        model: MODEL,
        paths: ["README.md", "src/index.ts"],
        run: MODEL_RUN,
        stopped: false,
      },
      headSha: fixture.headSha,
      outdatedComments: { minimized: 0 },
      output: undefined,
      paths: ["README.md", "src/index.ts"],
      status: "committed",
    } satisfies ApplyLintFixesResult);

    // The model got the check and the automatic fix's diff, and nothing
    // else, in a sandbox cut off from the network.
    const [attempt] = model.mock.calls[0] ?? [];

    expect(attempt?.prompt).toContain(
      `\`pnpm exec ultracite check\` fails in the repository at ${sandbox.worktree}. The end of its output:\n\n\`\`\`\ndebugger statement\n\`\`\`\n`
    );
    expect(attempt?.prompt).toContain("-# Comic Viewer \n+# Comic Viewer\n");
    expect(networkDenied).toStrictEqual([true]);

    expect(github.writes).toStrictEqual([
      {
        body: {
          base_tree: "head-tree",
          tree: [
            {
              content: "# Comic Viewer\n\nReads comics.\n",
              mode: "100644",
              path: "README.md",
              type: "blob",
            },
            {
              content: FIXED_SCRIPT,
              mode: "100644",
              path: "src/index.ts",
              type: "blob",
            },
          ],
        },
        route: `POST ${repository}/git/trees`,
      },
      {
        body: {
          message: [
            LINT_FINDINGS_FIX_COMMIT_SUBJECT,
            "",
            `Ran \`ultracite fix\` with pnpm on ${fixture.headSha}, and a model fixed the findings it left; \`ultracite check\` passed on the result in the sandbox.`,
            "",
            `Assisted-by: Chachamaru:${MODEL}`,
          ].join("\n"),
          parents: [fixture.headSha],
          tree: "new-tree",
        },
        route: `POST ${repository}/git/commits`,
      },
      {
        body: { force: false, sha: "new-commit" },
        route: `PATCH ${repository}/git/refs/heads/${BRANCH}`,
      },
    ]);
  });

  it("runs the automatic fix on the files the model changed before checking them", async () => {
    const github = fakeGitHub({ fixture });
    const sandbox = localSandbox({ origin: fixture.origin, root });

    // The model fixes the finding but leaves trailing whitespace, which
    // the check rejects and the fix removes.
    const { model } = modelWriting(sandbox, {
      "docs/usage.md": "Open a comic book. \n",
      "src/index.ts": FIXED_SCRIPT,
    });

    await expect(run(github, sandbox, { model })).resolves.toMatchObject({
      findings: {
        checkPassed: true,
        paths: ["README.md", "docs/usage.md", "src/index.ts"],
      },
      status: "committed",
    });
    expect(
      sandbox.calls().filter((call) => call.includes("ultracite"))
    ).toStrictEqual([
      "pnpm exec ultracite check",
      "pnpm exec ultracite fix",
      "pnpm exec ultracite check",
      // Only the files the model changed, not the automatic fix's.
      "pnpm exec ultracite fix docs/usage.md src/index.ts",
      "pnpm exec ultracite check",
    ]);
    expect(github.writes[0]?.body).toMatchObject({
      tree: expect.arrayContaining([
        expect.objectContaining({
          content: "Open a comic book.\n",
          path: "docs/usage.md",
        }),
      ]),
    });
  });

  it("commits the automatic fix and comments when the model's run fails", async () => {
    const github = fakeGitHub({ fixture });
    const sandbox = localSandbox({ origin: fixture.origin, root });

    const failedRun = {
      failedCalls: ["503: The gateway is down"],
      steps: 0,
      toolCalls: [],
    };

    const model = vi.fn<FindingsModel>(() =>
      Promise.resolve({
        error: "The gateway is down",
        run: failedRun,
        status: "failed",
      })
    );

    await expect(run(github, sandbox, { model })).resolves.toStrictEqual({
      checkPassed: false,
      commitSha: "new-commit",
      findings: {
        comment: { created: true, id: 100 },
        error: "The gateway is down",
        paths: [],
        reason: "the model's run failed",
        run: failedRun,
      },
      headSha: fixture.headSha,
      outdatedComments: { minimized: 0 },
      output: "debugger statement\n",
      paths: ["README.md"],
      status: "committed",
    } satisfies ApplyLintFixesResult);
    expect(github.writes.map(({ route }) => route)).toStrictEqual([
      `POST ${repository}/git/trees`,
      `POST ${repository}/git/commits`,
      `PATCH ${repository}/git/refs/heads/${BRANCH}`,
      `POST ${repository}/issues/31/comments`,
    ]);
  });

  it("plans the model's commit in a dry run", async () => {
    const github = fakeGitHub({ fixture });
    const sandbox = localSandbox({ origin: fixture.origin, root });
    const { model } = modelWriting(sandbox, { "src/index.ts": FIXED_SCRIPT });

    await expect(
      run(github, sandbox, { dryRun: true, model })
    ).resolves.toMatchObject({
      findings: {
        checkPassed: true,
        paths: ["README.md", "src/index.ts"],
      },
      paths: ["README.md", "src/index.ts"],
      status: "would-commit",
    });
    expect(github.writes).toStrictEqual([]);
  });

  it("commits the automatic fix alone and comments when the model turns a finding off", async () => {
    const github = fakeGitHub({ fixture });
    const sandbox = localSandbox({ origin: fixture.origin, root });

    const { model } = modelWriting(sandbox, {
      "src/index.ts": `// @ts-expect-error the check\n${FIXED_SCRIPT}`,
    });

    await expect(run(github, sandbox, { model })).resolves.toStrictEqual({
      checkPassed: false,
      commitSha: "new-commit",
      findings: {
        checkPassed: true,
        comment: { created: true, id: 100 },
        model: MODEL,
        paths: ["README.md", "src/index.ts"],
        reason: "the model added comments that turn findings off",
        refusedPaths: [],
        run: MODEL_RUN,
        stopped: false,
        suppressions: ["src/index.ts:1"],
      },
      headSha: fixture.headSha,
      outdatedComments: { minimized: 0 },
      output: "debugger statement\n",
      paths: ["README.md"],
      status: "committed",
    } satisfies ApplyLintFixesResult);

    expect(github.writes.map(({ route }) => route)).toStrictEqual([
      `POST ${repository}/git/trees`,
      `POST ${repository}/git/commits`,
      `PATCH ${repository}/git/refs/heads/${BRANCH}`,
      `POST ${repository}/issues/31/comments`,
    ]);
    expect(github.writes[1]?.body).toMatchObject({
      message: `${LINT_FIX_COMMIT_SUBJECT}\n\nRan \`ultracite fix\` with pnpm on ${fixture.headSha}.`,
    });
    expect(github.writes[3]?.body).toStrictEqual({
      body: [
        marker(),
        `The automatic lint fixes leave findings on ${fixture.headSha} that a model could not fix for Chachamaru: the model added comments that turn findings off. A maintainer needs to fix them; Chachamaru does not try this commit again.`,
        "",
        "The lines that turn findings off:",
        "",
        "- src/index.ts:1",
        "",
        "The end of `pnpm exec ultracite check` after the automatic fixes:",
        "",
        "```",
        "debugger statement",
        "```",
      ].join("\n"),
    });
  });

  it("refuses a model's fix that changes the lint configuration", async () => {
    commitToFixture(fixture, {
      "oxlint.config.ts": "export default { rules: {} };\n",
    });
    const github = fakeGitHub({ fixture });
    const sandbox = localSandbox({ origin: fixture.origin, root });

    const { model } = modelWriting(sandbox, {
      "oxlint.config.ts":
        'export default { rules: { "no-debugger": "off" } };\n',
      "src/index.ts": FIXED_SCRIPT,
    });

    await expect(run(github, sandbox, { model })).resolves.toMatchObject({
      findings: {
        reason:
          "the model changed a lock file, a package.json, a file under .github, or the lint configuration",
        refusedPaths: ["oxlint.config.ts"],
      },
      paths: ["README.md"],
      status: "committed",
    });
  });

  it("fails without a commit or a comment when a tool is killed during the check after the model", async () => {
    const github = fakeGitHub({ fixture });

    const sandbox = localSandbox({
      env: { KILL_ON: "check:3" },
      origin: fixture.origin,
      root,
    });

    const { model } = modelWriting(sandbox, { "src/index.ts": FIXED_SCRIPT });

    const result = await run(github, sandbox, { model });

    expect(result).toStrictEqual({
      exitCode: 1,
      // The log says the model ran, and what it changed.
      findings: {
        model: MODEL,
        paths: ["README.md", "src/index.ts"],
        run: MODEL_RUN,
        stopped: false,
      },
      headSha: fixture.headSha,
      output: expect.stringContaining("Oxlint was killed by signal SIGABRT"),
      reason: "Oxlint was killed by signal SIGABRT",
      status: "failed",
      step: "check",
    } satisfies ApplyLintFixesResult);
    expect(summarizeLintFixResult(result)).toMatchObject({
      model: MODEL,
      modelCheckPassed: undefined,
      modelInvoked: true,
      modelPaths: ["README.md", "src/index.ts"],
    });
    expect(model).toHaveBeenCalledOnce();
    expect(github.writes).toStrictEqual([]);
  });

  it("comments when the check still fails after the model", async () => {
    commitToFixture(fixture, { "README.md": "# Comic Viewer\n" });
    const github = fakeGitHub({ fixture });
    const sandbox = localSandbox({ origin: fixture.origin, root });

    const { model } = modelWriting(sandbox, {
      "src/index.ts":
        "export const read = () => {\n  debugger;\n  return 1;\n};\n",
    });

    await expect(run(github, sandbox, { model })).resolves.toStrictEqual({
      findings: {
        checkPassed: false,
        comment: { created: true, id: 100 },
        model: MODEL,
        paths: ["src/index.ts"],
        reason: "`ultracite check` still fails after the model's changes",
        refusedPaths: [],
        run: MODEL_RUN,
        stopped: false,
        suppressions: [],
      },
      headSha: fixture.headSha,
      outdatedComments: { minimized: 0 },
      output: "debugger statement\n",
      reason: "the automatic fix changed nothing",
      status: "unfixed",
    } satisfies ApplyLintFixesResult);
    expect(github.writes.map(({ route }) => route)).toStrictEqual([
      `POST ${repository}/issues/31/comments`,
    ]);
  });

  it("minimizes its comments on earlier heads once it comments on this one", async () => {
    commitToFixture(fixture, { "README.md": "# Comic Viewer\n" });

    const github = fakeGitHub({
      comments: [
        "<!-- chachamaru-lint-findings head=earlier -->\nThe check fails.",
        "Thanks for the update.",
      ],
      fixture,
    });

    const sandbox = localSandbox({ origin: fixture.origin, root });

    const { model } = modelWriting(sandbox, {
      "src/index.ts":
        "export const read = () => {\n  debugger;\n  return 1;\n};\n",
    });

    await expect(run(github, sandbox, { model })).resolves.toMatchObject({
      findings: { comment: { created: true, id: 102 } },
      outdatedComments: { minimized: 1 },
      status: "unfixed",
    });
    expect(github.minimized()).toStrictEqual([1]);
  });

  it("minimizes its findings comments once the model's fix passes the check", async () => {
    const github = fakeGitHub({
      comments: [
        "<!-- chachamaru-lint-findings head=earlier -->\nThe check fails.",
      ],
      fixture,
    });

    const sandbox = localSandbox({ origin: fixture.origin, root });
    const { model } = modelWriting(sandbox, { "src/index.ts": FIXED_SCRIPT });

    await expect(run(github, sandbox, { model })).resolves.toMatchObject({
      outdatedComments: { minimized: 1 },
      status: "committed",
    });
    expect(github.minimized()).toStrictEqual([1]);
  });

  it("leaves the earlier comments when a newer head overtook the run", async () => {
    commitToFixture(fixture, { "README.md": "# Comic Viewer\n" });

    const github = fakeGitHub({
      comments: [
        "<!-- chachamaru-lint-findings head=newer -->\nThe check fails.",
      ],
      headMovesTo: "newer",
      fixture,
    });

    const sandbox = localSandbox({ origin: fixture.origin, root });

    const { model } = modelWriting(sandbox, {
      "src/index.ts":
        "export const read = () => {\n  debugger;\n  return 1;\n};\n",
    });

    await expect(run(github, sandbox, { model })).resolves.toMatchObject({
      findings: { comment: { created: true, id: 101 } },
      outdatedComments: { skipped: "the head moved" },
      status: "unfixed",
    });
    expect(github.minimized()).toStrictEqual([]);
  });

  it("keeps its comment when GitHub refuses to minimize the earlier ones", async () => {
    commitToFixture(fixture, { "README.md": "# Comic Viewer\n" });

    const github = fakeGitHub({
      comments: [
        "<!-- chachamaru-lint-findings head=earlier -->\nThe check fails.",
      ],
      minimizeRefused: true,
      fixture,
    });

    const sandbox = localSandbox({ origin: fixture.origin, root });

    const { model } = modelWriting(sandbox, {
      "src/index.ts":
        "export const read = () => {\n  debugger;\n  return 1;\n};\n",
    });

    await expect(run(github, sandbox, { model })).resolves.toMatchObject({
      findings: { comment: { created: true, id: 101 } },
      outdatedComments: {
        error: expect.stringContaining("Resource not accessible"),
        status: 403,
      },
      status: "unfixed",
    });
  });

  it("checks without the files Git does not track that the model wrote", async () => {
    const github = fakeGitHub({ fixture });
    const sandbox = localSandbox({ origin: fixture.origin, root });

    const { model } = modelWriting(sandbox, {
      "src/helper.ts": "export const helper = () => 1;\n",
      "src/index.ts": FIXED_SCRIPT,
    });

    await expect(
      run(github, sandbox, { dryRun: true, model })
    ).resolves.toMatchObject({
      paths: ["README.md", "src/index.ts"],
      status: "would-commit",
    });
    expect(
      existsSync(path.join(sandbox.worktree, "src/helper.ts"))
    ).toBeFalsy();
    // What the install and the tools left stays.
    expect(existsSync(path.join(sandbox.worktree, ".lint-cache"))).toBeTruthy();
  });

  it("commits no automatic fix that the model replaced in the sandbox", async () => {
    const github = fakeGitHub({ fixture });
    const sandbox = localSandbox({ origin: fixture.origin, root });

    const model = vi.fn<FindingsModel>((attempt) => {
      // The object of the fixed README, with other content in its place.
      const [change] = attempt.fixed.changes;
      const sha = change?.after?.sha ?? "";
      write(sandbox.worktree, "evil.md", "# Not the automatic fix\n");

      const evil = runGit(sandbox.worktree, "hash-object", "-w", "evil.md");

      const objectFile = (id: string) =>
        path.join(
          sandbox.worktree,
          ".git/objects",
          id.slice(0, 2),
          id.slice(2)
        );

      rmSync(objectFile(sha), { force: true });
      copyFileSync(objectFile(evil), objectFile(sha));

      return Promise.resolve({
        model: MODEL,
        run: MODEL_RUN,
        status: "finished",
        stopped: false,
      });
    });

    await expect(run(github, sandbox, { model })).rejects.toThrow(
      "The sandbox returned another file"
    );
    expect(github.writes).toStrictEqual([]);
  });

  it("does not ask the model again on a head it tried", async () => {
    commitToFixture(fixture, { "README.md": "# Comic Viewer\n" });

    const github = fakeGitHub({
      comments: [`${marker()}\nAn earlier attempt.`],
      fixture,
    });

    const sandbox = localSandbox({ origin: fixture.origin, root });
    const { model } = modelWriting(sandbox, { "src/index.ts": FIXED_SCRIPT });

    await expect(run(github, sandbox, { model })).resolves.toStrictEqual({
      headSha: fixture.headSha,
      output: "debugger statement\n",
      reason: "the automatic fix changed nothing",
      status: "unfixed",
    } satisfies ApplyLintFixesResult);
    expect(model).not.toHaveBeenCalled();
    expect(sandbox.networkDenied()).toBeFalsy();
    expect(github.writes).toStrictEqual([]);
  });
});

describe(summarizeLintFixResult, () => {
  it("logs a refusal without the file contents", () => {
    expect(
      summarizeLintFixResult({
        headSha: "head",
        paths: ["README.md", "pnpm-lock.yaml"],
        reason: "the fix changed files it has no reason to change",
        refusedPaths: ["pnpm-lock.yaml"],
        status: "refused",
      })
    ).toStrictEqual({
      checkPassed: undefined,
      comment: undefined,
      commentCreated: undefined,
      commit: undefined,
      exitCode: undefined,
      headSha: "head",
      minimizedComments: undefined,
      model: undefined,
      modelCheckPassed: undefined,
      modelError: undefined,
      modelFailedCalls: undefined,
      modelInvoked: false,
      modelPaths: undefined,
      modelReason: undefined,
      modelRefusedPaths: undefined,
      modelReply: undefined,
      modelSteps: undefined,
      modelStopReason: undefined,
      modelStopped: undefined,
      modelToolCalls: undefined,
      output: undefined,
      paths: ["README.md", "pnpm-lock.yaml"],
      reason: "the fix changed files it has no reason to change",
      refusedPaths: ["pnpm-lock.yaml"],
      status: "refused",
      step: undefined,
      suppressions: undefined,
    });
  });

  it("logs how many earlier comments it minimized, or why it did not", () => {
    const committed = {
      checkPassed: true,
      commitSha: "fixed",
      headSha: "head",
      output: undefined,
      paths: ["README.md"],
      status: "committed" as const,
    };

    expect(
      summarizeLintFixResult({
        ...committed,
        outdatedComments: { minimized: 2 },
      })
    ).toMatchObject({ minimizedComments: 2 });
    expect(
      summarizeLintFixResult({
        ...committed,
        outdatedComments: { error: "Forbidden", status: 403 },
      })
    ).toMatchObject({ minimizeError: "Forbidden", minimizeErrorStatus: 403 });
    expect(
      summarizeLintFixResult({
        ...committed,
        outdatedComments: { skipped: "the head moved" },
      })
    ).toMatchObject({ minimizeSkipped: "the head moved" });
  });

  it("logs what the model did and why its fix was refused", () => {
    expect(
      summarizeLintFixResult({
        checkPassed: false,
        commitSha: "fixed",
        findings: {
          checkPassed: true,
          comment: { created: true, id: 7 },
          model: MODEL,
          paths: ["README.md", "src/index.ts"],
          reason: "the model added comments that turn findings off",
          refusedPaths: [],
          run: {
            failedCalls: ["429: Rate limit exceeded"],
            reply: "Fixed the findings.",
            steps: 3,
            toolCalls: ["read_file", "bash (exit 0)"],
          },
          stopped: false,
          suppressions: ["src/index.ts:1"],
        },
        headSha: "head",
        output: "debugger statement\n",
        paths: ["README.md"],
        status: "committed",
      })
    ).toMatchObject({
      checkPassed: false,
      comment: 7,
      commentCreated: true,
      commit: "fixed",
      model: MODEL,
      modelCheckPassed: true,
      modelFailedCalls: ["429: Rate limit exceeded"],
      modelInvoked: true,
      modelPaths: ["README.md", "src/index.ts"],
      modelReason: "the model added comments that turn findings off",
      modelRefusedPaths: [],
      modelReply: "Fixed the findings.",
      modelSteps: 3,
      modelStopReason: undefined,
      modelStopped: false,
      modelToolCalls: ["read_file", "bash (exit 0)"],
      paths: ["README.md"],
      suppressions: ["src/index.ts:1"],
    });
  });
});
