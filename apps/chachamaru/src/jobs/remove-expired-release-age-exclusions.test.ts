import { createGitHubClient } from "@publira/github";
import type { GitHubApp } from "@publira/github";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import type { Log } from "#runtime/log.ts";

import {
  CLEANUP_BRANCH,
  removeExpiredReleaseAgeExclusions,
  removeExpiredReleaseAgeExclusionsEverywhere,
} from "./remove-expired-release-age-exclusions.ts";
import type { ExclusionEditor } from "./remove-expired-release-age-exclusions.ts";

// pnpm-workspace.yaml of publira/website after publira/website#113, cut down
// to two of the pinned @next/* packages.
const workspaceManifest = `allowBuilds:
  lefthook: true
minimumReleaseAgeExclude:
  - "@publira/*"
  # Next.js 16.3.8, the September 30, 2026 security release. Drop the pins
  # once the release is a day old.
  # https://nextjs.org/blog/september-2026-security-release
  - "@next/env@16.3.8"
  - next@16.3.8
`;

const cleanedManifest = `allowBuilds:
  lefthook: true
minimumReleaseAgeExclude:
  - "@publira/*"
`;

const nextPackument = { time: { "16.3.8": "2026-09-30T08:00:00.000Z" } };

const oxlintPackument = { time: { "1.98.0": "2026-12-14T12:26:00.000Z" } };

const packuments = new Map<string, { time: Record<string, string> }>([
  ["/@next%2fenv", nextPackument],
  ["/next", nextPackument],
  ["/oxlint", oxlintPackument],
  ["/@oxlint%2fplugins", oxlintPackument],
  ["/@oxlint%2fbinding-darwin-arm64", oxlintPackument],
  [
    "/@oxlint%2fbinding-linux-x64-gnu",
    { time: { "1.98.0": "2026-12-14T12:30:00.000Z" } },
  ],
]);

// Inside the one-day window, and past it.
const BEFORE_EXPIRY = new Date("2026-10-01T07:00:00.000Z");
const AFTER_EXPIRY = new Date("2026-10-01T09:00:00.000Z");

const repository = "/repos/publira/website";

const fileResponse = (content?: string) =>
  content === undefined
    ? Response.json({ message: "Not Found" }, { status: 404 })
    : Response.json({
        content: Buffer.from(content).toString("base64"),
        encoding: "base64",
        type: "file",
      });

interface FakeOptions {
  /** `false` for an empty repository, whose default branch has no commit. */
  branchExists?: boolean;
  /** `null` when the repository has no pnpm-workspace.yaml. */
  manifest?: string | null;
  /** Its pnpm-lock.yaml, if it has one. */
  lockfile?: string;
  /** The open cleanup pull request's version of the file. */
  openPullRequest?: string;
  /** Its title and body. */
  openPullRequestText?: { title: string; body: string };
  /** How many commits it is ahead of the base, and what they change. */
  aheadBy?: number;
  changedFiles?: string[];
  /** The message of its head commit. */
  headMessage?: string;
  /** The last closed cleanup pull request's version of the file. */
  closedPullRequest?: string;
  /** Whether it was merged. */
  closedMerged?: boolean;
  /** How many commits it is ahead of the base, and what they change. */
  closedAheadBy?: number;
  closedChangedFiles?: string[];
}

// Answers the GitHub API and the npm registry, and records the writes.
const fake = ({
  branchExists = true,
  manifest = workspaceManifest,
  lockfile,
  openPullRequest,
  openPullRequestText = { body: "", title: "" },
  aheadBy = 1,
  changedFiles = ["pnpm-workspace.yaml"],
  headMessage = "chore(deps): remove expired minimumReleaseAgeExclude entries",
  closedPullRequest,
  closedMerged = false,
  closedAheadBy = 1,
  closedChangedFiles = ["pnpm-workspace.yaml"],
}: FakeOptions = {}) => {
  const writes: { route: string; body: unknown }[] = [];

  const fetchImpl = vi.fn<typeof fetch>((input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const route = `${method} ${decodeURIComponent(url.pathname)}`;

    if (url.hostname === "registry.npmjs.org") {
      const packument = packuments.get(url.pathname);

      return Promise.resolve(
        packument === undefined
          ? new Response("Not Found", { status: 404 })
          : Response.json(packument)
      );
    }

    if (method !== "GET") {
      writes.push({ body: JSON.parse(String(init?.body)), route });
    }

    const responses = new Map<string, () => Response>([
      [`GET ${repository}`, () => Response.json({ default_branch: "main" })],
      [
        `GET ${repository}/branches/main`,
        () =>
          branchExists
            ? Response.json({ commit: { sha: "base" } })
            : Response.json({ message: "Branch not found" }, { status: 404 }),
      ],
      [
        `GET ${repository}/contents/pnpm-workspace.yaml`,
        () => {
          const versions = new Map([
            ["pull-head", openPullRequest],
            ["closed-head", closedPullRequest],
          ]);

          const ref = url.searchParams.get("ref") ?? "";

          return fileResponse(
            versions.has(ref) ? versions.get(ref) : (manifest ?? undefined)
          );
        },
      ],
      [`GET ${repository}/contents/.npmrc`, () => fileResponse()],
      [
        `GET ${repository}/contents/pnpm-lock.yaml`,
        () => fileResponse(lockfile),
      ],
      [
        `GET ${repository}/pulls`,
        () => {
          if (url.searchParams.get("state") === "closed") {
            return Response.json(
              closedPullRequest === undefined
                ? []
                : [
                    {
                      head: { sha: "closed-head" },
                      html_url: "https://github.com/publira/website/pull/119",
                      merged_at: closedMerged
                        ? "2026-10-01T10:00:00.000Z"
                        : null,
                      number: 119,
                    },
                  ]
            );
          }

          return Response.json(
            openPullRequest === undefined
              ? []
              : [
                  {
                    ...openPullRequestText,
                    head: { sha: "pull-head" },
                    html_url: "https://github.com/publira/website/pull/120",
                    number: 120,
                  },
                ]
          );
        },
      ],
      [
        `GET ${repository}/compare/base...pull-head`,
        () =>
          Response.json({
            ahead_by: aheadBy,
            commits: [{ commit: { message: headMessage } }],
            files: changedFiles.map((filename) => ({ filename })),
          }),
      ],
      [
        `GET ${repository}/compare/base...closed-head`,
        () =>
          Response.json({
            ahead_by: closedAheadBy,
            commits: [
              {
                commit: {
                  message:
                    "chore(deps): remove expired minimumReleaseAgeExclude entries",
                },
              },
            ],
            files: closedChangedFiles.map((filename) => ({ filename })),
          }),
      ],
      [
        `GET ${repository}/git/commits/base`,
        () => Response.json({ tree: { sha: "base-tree" } }),
      ],
      [
        `GET ${repository}/branches/${CLEANUP_BRANCH}`,
        () => Response.json({ message: "Branch not found" }, { status: 404 }),
      ],
      [
        `POST ${repository}/git/trees`,
        () => Response.json({ sha: "new-tree" }),
      ],
      [
        `POST ${repository}/git/commits`,
        () => Response.json({ sha: "new-commit" }),
      ],
      [`POST ${repository}/git/refs`, () => Response.json({})],
      [`PATCH ${repository}/pulls/120`, () => Response.json({})],
      [
        `POST ${repository}/pulls`,
        () =>
          Response.json({
            html_url: "https://github.com/publira/website/pull/121",
            number: 121,
          }),
      ],
    ]);

    const respond = responses.get(route);

    return Promise.resolve(
      respond === undefined
        ? Response.json({ message: "Not Found" }, { status: 404 })
        : respond()
    );
  });

  return {
    options: {
      octokit: createGitHubClient({ fetch: fetchImpl }),
      owner: "publira",
      registry: { fetch: fetchImpl },
      repo: "website",
    },
    /** The paths of every request, in order. */
    get paths() {
      return fetchImpl.mock.calls.map(
        ([input]) => new URL(String(input)).pathname
      );
    },
    /** The refs each path was read at, in order. */
    get refs() {
      return fetchImpl.mock.calls.map(([input]) => {
        const url = new URL(String(input));

        return `${url.pathname}?ref=${url.searchParams.get("ref") ?? ""}`;
      });
    },
    writes,
  };
};

const pullRequestSchema = z.looseObject({ body: z.string() });
const commitSchema = z.looseObject({ message: z.string() });
const pullRequestTextSchema = z.object({ body: z.string(), title: z.string() });

const MODEL = "anthropic/claude-sonnet-5.5";

const neverCalled: ExclusionEditor = () =>
  Promise.reject(new Error("The editor must not be called"));

describe(removeExpiredReleaseAgeExclusions, () => {
  it("stops before the registry when nothing is pinned", async () => {
    const github = fake({
      manifest: 'minimumReleaseAgeExclude:\n  - "@publira/*"\n',
    });

    await expect(
      removeExpiredReleaseAgeExclusions({
        ...github.options,
        editor: neverCalled,
        now: AFTER_EXPIRY,
      })
    ).resolves.toStrictEqual({
      reports: [
        {
          selector: "@publira/*",
          verdict: { action: "keep", reason: "unpinned" },
        },
      ],
      status: "nothing-expired",
    });
    expect(github.paths).not.toContain("/next");
    expect(github.writes).toStrictEqual([]);
  });

  it("does nothing while the release is inside the window", async () => {
    const github = fake();

    await expect(
      removeExpiredReleaseAgeExclusions({
        ...github.options,
        editor: neverCalled,
        now: BEFORE_EXPIRY,
      })
    ).resolves.toMatchObject({ status: "nothing-expired" });
    expect(github.paths).not.toContain(`${repository}/pulls`);
    expect(github.writes).toStrictEqual([]);
  });

  it("skips a repository without pnpm-workspace.yaml", async () => {
    const github = fake({ manifest: null });

    await expect(
      removeExpiredReleaseAgeExclusions({
        ...github.options,
        now: AFTER_EXPIRY,
      })
    ).resolves.toStrictEqual({
      reason: "the branch main has no pnpm-workspace.yaml",
      status: "skipped",
    });
    expect(github.writes).toStrictEqual([]);
  });

  it("skips an empty repository, whose default branch does not exist", async () => {
    const github = fake({ branchExists: false });

    await expect(
      removeExpiredReleaseAgeExclusions({
        ...github.options,
        now: AFTER_EXPIRY,
      })
    ).resolves.toStrictEqual({
      reason: "the branch main does not exist",
      status: "skipped",
    });
    expect(github.paths).not.toContain(
      `${repository}/contents/pnpm-workspace.yaml`
    );
    expect(github.writes).toStrictEqual([]);
  });

  it("opens a pull request that removes the expired block", async () => {
    const github = fake();

    const result = await removeExpiredReleaseAgeExclusions({
      ...github.options,
      editor: neverCalled,
      now: AFTER_EXPIRY,
    });

    expect(result).toStrictEqual({
      committed: true,
      editedBy: "rules",
      expired: [
        {
          availableAt: new Date("2026-10-01T08:00:00.000Z"),
          selector: "@next/env@16.3.8",
        },
        {
          availableAt: new Date("2026-10-01T08:00:00.000Z"),
          selector: "next@16.3.8",
        },
      ],
      model: undefined,
      pullRequest: {
        created: true,
        number: 121,
        url: "https://github.com/publira/website/pull/121",
      },
      status: "pull-request",
    });
    expect(github.writes.map(({ route }) => route)).toStrictEqual([
      `POST ${repository}/git/trees`,
      `POST ${repository}/git/commits`,
      `POST ${repository}/git/refs`,
      `POST ${repository}/pulls`,
    ]);
    expect(github.writes[0]?.body).toMatchObject({
      base_tree: "base-tree",
      tree: [{ content: cleanedManifest, path: "pnpm-workspace.yaml" }],
    });
    expect(github.writes[2]?.body).toMatchObject({
      ref: `refs/heads/${CLEANUP_BRANCH}`,
    });
  });

  it("explains in the pull request why the entries can go", async () => {
    const github = fake();

    await removeExpiredReleaseAgeExclusions({
      ...github.options,
      now: AFTER_EXPIRY,
    });

    const pullRequest = pullRequestSchema.parse(github.writes[3]?.body);

    expect(pullRequest).toMatchObject({
      base: "main",
      head: CLEANUP_BRANCH,
      title: "chore(deps): remove expired minimumReleaseAgeExclude entries",
    });
    expect(pullRequest.body).toContain(
      "| `next@16.3.8` | 2026-10-01T08:00:00.000Z |"
    );
    expect(pullRequest.body).toContain("(1440 minutes)");
    expect(pullRequest.body).toContain("no model was involved");
    expect(pullRequest.body).not.toContain("Assisted-by");
  });

  describe("an entry that pins versions of a name pattern", () => {
    // Cut down from the pnpm-workspace.yaml of publira/publira.
    const oxlintManifest = `minimumReleaseAgeExclude:
  - "@publira/*"
  # oxlint 1.98.0 fixes a crash in JS plugins. Drop these three entries with
  # the next oxlint update.
  - "@oxlint/binding-*@1.98.0"
  - "@oxlint/plugins@1.98.0"
  - oxlint@1.98.0
`;

    const oxlintLockfile = `lockfileVersion: '9.0'

packages:

  '@oxlint/binding-darwin-arm64@1.98.0':
    resolution: {integrity: sha512-a}

  '@oxlint/binding-linux-x64-gnu@1.98.0':
    resolution: {integrity: sha512-b}

  '@oxlint/plugins@1.98.0':
    resolution: {integrity: sha512-c}

  oxlint@1.98.0:
    resolution: {integrity: sha512-d}
`;

    // The last binding leaves the one-day window at 12:30.
    const BEFORE_BINDINGS = new Date("2026-12-15T12:28:00.000Z");
    const AFTER_BINDINGS = new Date("2026-12-15T12:31:00.000Z");

    it("removes it with the entries that came with it", async () => {
      const github = fake({
        lockfile: oxlintLockfile,
        manifest: oxlintManifest,
      });

      const result = await removeExpiredReleaseAgeExclusions({
        ...github.options,
        editor: neverCalled,
        now: AFTER_BINDINGS,
      });

      expect(result).toMatchObject({
        editedBy: "rules",
        expired: [
          {
            availableAt: new Date("2026-12-15T12:30:00.000Z"),
            selector: "@oxlint/binding-*@1.98.0",
          },
          {
            availableAt: new Date("2026-12-15T12:26:00.000Z"),
            selector: "@oxlint/plugins@1.98.0",
          },
          {
            availableAt: new Date("2026-12-15T12:26:00.000Z"),
            selector: "oxlint@1.98.0",
          },
        ],
        status: "pull-request",
      });
      expect(github.writes[0]?.body).toMatchObject({
        tree: [
          {
            content: 'minimumReleaseAgeExclude:\n  - "@publira/*"\n',
            path: "pnpm-workspace.yaml",
          },
        ],
      });
      expect(github.refs).toContain(
        `${repository}/contents/pnpm-lock.yaml?ref=base`
      );

      const pullRequest = pullRequestSchema.parse(github.writes[3]?.body);

      expect(pullRequest.body).toContain(
        "| `@oxlint/binding-*@1.98.0` | 2026-12-15T12:30:00.000Z |"
      );
      expect(pullRequest.body).toContain(
        "stands for the packages `pnpm-lock.yaml` lists"
      );
    });

    it("waits while a package it matches is inside the window", async () => {
      const github = fake({
        lockfile: oxlintLockfile,
        manifest: oxlintManifest,
      });

      // The comment above the entries speaks of all three, so the rules
      // leave the lines to delete to a model.
      const editor = vi.fn<ExclusionEditor>(() =>
        Promise.resolve({ lineNumbers: [6, 7], model: MODEL })
      );

      const result = await removeExpiredReleaseAgeExclusions({
        ...github.options,
        editor,
        now: BEFORE_BINDINGS,
      });

      expect(result).toMatchObject({
        expired: [
          { selector: "@oxlint/plugins@1.98.0" },
          { selector: "oxlint@1.98.0" },
        ],
      });
      expect(editor.mock.calls[0]?.[0].selectors).toStrictEqual([
        "@oxlint/plugins@1.98.0",
        "oxlint@1.98.0",
      ]);
    });

    it.each([
      ["matches no package in the lock file", "lockfileVersion: '9.0'\n"],
      ["is in a repository without a lock file", undefined],
    ])("keeps it when it %s", async (_, lockfile) => {
      const github = fake({
        manifest: 'minimumReleaseAgeExclude:\n  - "@oxlint/binding-*@1.98.0"\n',
        lockfile,
      });

      await expect(
        removeExpiredReleaseAgeExclusions({
          ...github.options,
          now: AFTER_BINDINGS,
        })
      ).resolves.toStrictEqual({
        reports: [
          {
            selector: "@oxlint/binding-*@1.98.0",
            verdict: { action: "keep", reason: "unmatched" },
          },
        ],
        status: "nothing-expired",
      });
    });

    it("reads no lock file when no entry needs it", async () => {
      const github = fake({ lockfile: oxlintLockfile });

      await removeExpiredReleaseAgeExclusions({
        ...github.options,
        now: AFTER_EXPIRY,
      });

      expect(github.paths).not.toContain(
        `${repository}/contents/pnpm-lock.yaml`
      );
    });
  });

  it("leaves an open pull request that already holds the cleanup", async () => {
    // The pull request a first run opened.
    const first = fake();
    await removeExpiredReleaseAgeExclusions({
      ...first.options,
      now: AFTER_EXPIRY,
    });

    const github = fake({
      openPullRequest: cleanedManifest,
      openPullRequestText: pullRequestTextSchema.parse(first.writes[3]?.body),
    });

    await expect(
      removeExpiredReleaseAgeExclusions({
        ...github.options,
        editor: neverCalled,
        now: AFTER_EXPIRY,
      })
    ).resolves.toMatchObject({
      committed: false,
      editedBy: "rules",
      pullRequest: { created: false, number: 120 },
      status: "pull-request",
    });
    expect(github.writes).toStrictEqual([]);
  });

  it("restores the title and body of an open pull request", async () => {
    const github = fake({
      openPullRequest: cleanedManifest,
      openPullRequestText: { body: "Edited by hand.", title: "Cleanup" },
    });

    await removeExpiredReleaseAgeExclusions({
      ...github.options,
      now: AFTER_EXPIRY,
    });

    expect(github.writes).toMatchObject([
      {
        body: {
          body: expect.stringContaining("no model was involved"),
          title: "chore(deps): remove expired minimumReleaseAgeExclude entries",
        },
        route: `PATCH ${repository}/pulls/120`,
      },
    ]);
  });

  it.each([
    // Someone pushed a change to another file onto the cleanup branch.
    { changedFiles: ["pnpm-workspace.yaml", "package.json"] },
    // Or a commit below a cleanup commit.
    { aheadBy: 2, changedFiles: ["pnpm-workspace.yaml", "package.json"] },
    { aheadBy: 2 },
    // Or a cleanup of their own that the rules would not have made.
    { openPullRequest: `${cleanedManifest}# Edited by hand.\n` },
  ])("replaces an open pull request that holds more: %j", async (options) => {
    const github = fake({ openPullRequest: cleanedManifest, ...options });

    await removeExpiredReleaseAgeExclusions({
      ...github.options,
      now: AFTER_EXPIRY,
    });

    expect(github.writes.map(({ route }) => route)).toStrictEqual([
      `POST ${repository}/git/trees`,
      `POST ${repository}/git/commits`,
      `POST ${repository}/git/refs`,
      `PATCH ${repository}/pulls/120`,
    ]);
  });

  it("updates an open pull request that holds another cleanup", async () => {
    // Opened when only @next/env had expired.
    const github = fake({
      openPullRequest: workspaceManifest.replace(
        '  - "@next/env@16.3.8"\n',
        ""
      ),
    });

    await removeExpiredReleaseAgeExclusions({
      ...github.options,
      now: AFTER_EXPIRY,
    });

    expect(github.writes.map(({ route }) => route)).toStrictEqual([
      `POST ${repository}/git/trees`,
      `POST ${repository}/git/commits`,
      `POST ${repository}/git/refs`,
      `PATCH ${repository}/pulls/120`,
    ]);
  });

  describe("when a maintainer closed a cleanup without merging it", () => {
    it("does not propose the same cleanup again", async () => {
      const github = fake({ closedPullRequest: cleanedManifest });

      await expect(
        removeExpiredReleaseAgeExclusions({
          ...github.options,
          editor: neverCalled,
          now: AFTER_EXPIRY,
        })
      ).resolves.toStrictEqual({
        expired: [
          {
            availableAt: new Date("2026-10-01T08:00:00.000Z"),
            selector: "@next/env@16.3.8",
          },
          {
            availableAt: new Date("2026-10-01T08:00:00.000Z"),
            selector: "next@16.3.8",
          },
        ],
        pullRequest: {
          number: 119,
          url: "https://github.com/publira/website/pull/119",
        },
        status: "declined",
      });
      expect(github.writes).toStrictEqual([]);
    });

    it("does not propose it with comments edited differently", async () => {
      // The comment kept, which the rules would have removed.
      const github = fake({
        closedPullRequest: workspaceManifest.replace(
          '  - "@next/env@16.3.8"\n  - next@16.3.8\n',
          ""
        ),
      });

      await expect(
        removeExpiredReleaseAgeExclusions({
          ...github.options,
          editor: neverCalled,
          now: AFTER_EXPIRY,
        })
      ).resolves.toMatchObject({ status: "declined" });
      expect(github.writes).toStrictEqual([]);
    });

    it.each([
      // Closed when only @next/env had expired.
      {
        closedPullRequest: workspaceManifest.replace(
          '  - "@next/env@16.3.8"\n',
          ""
        ),
      },
      // Closed before another entry was added to the file.
      {
        closedPullRequest: cleanedManifest,
        manifest: workspaceManifest.replace(
          '  - "@publira/*"\n',
          '  - "@publira/*"\n  - "@types/*"\n'
        ),
      },
      // Merged, and the entries added again since.
      { closedMerged: true, closedPullRequest: cleanedManifest },
      // Closed while it held a change to another file as well.
      {
        closedChangedFiles: ["pnpm-workspace.yaml", "package.json"],
        closedPullRequest: cleanedManifest,
      },
      // Or a commit below the cleanup commit.
      { closedAheadBy: 2, closedPullRequest: cleanedManifest },
    ])("proposes a different cleanup: %j", async (options) => {
      const github = fake(options);

      await expect(
        removeExpiredReleaseAgeExclusions({
          ...github.options,
          now: AFTER_EXPIRY,
        })
      ).resolves.toMatchObject({
        pullRequest: { created: true, number: 121 },
        status: "pull-request",
      });
      expect(github.writes.map(({ route }) => route)).toContain(
        `POST ${repository}/pulls`
      );
    });

    it("leaves an open pull request opened after it", async () => {
      const github = fake({
        closedPullRequest: cleanedManifest,
        openPullRequest: cleanedManifest,
      });

      await expect(
        removeExpiredReleaseAgeExclusions({
          ...github.options,
          now: AFTER_EXPIRY,
        })
      ).resolves.toMatchObject({
        committed: false,
        pullRequest: { number: 120 },
        status: "pull-request",
      });
    });

    it("still plans the cleanup in a dry run", async () => {
      const github = fake({ closedPullRequest: cleanedManifest });

      await expect(
        removeExpiredReleaseAgeExclusions({
          ...github.options,
          dryRun: true,
          now: AFTER_EXPIRY,
        })
      ).resolves.toMatchObject({ source: cleanedManifest, status: "planned" });
    });
  });

  describe("when comments make the edit ambiguous", () => {
    // The comment covers an entry that stays.
    const manifest = `minimumReleaseAgeExclude:
  # The Next.js 16.3.8 security release, and the webpack fix it needs.
  - next@16.3.8
  - webpack@5.102.1
`;

    it("lets the editor choose the lines, then checks them", async () => {
      const github = fake({ manifest });

      const editor = vi.fn<ExclusionEditor>(() =>
        Promise.resolve({ lineNumbers: [3], model: MODEL })
      );

      await expect(
        removeExpiredReleaseAgeExclusions({
          ...github.options,
          dryRun: true,
          editor,
          now: AFTER_EXPIRY,
        })
      ).resolves.toMatchObject({
        editedBy: "model",
        source: `minimumReleaseAgeExclude:
  # The Next.js 16.3.8 security release, and the webpack fix it needs.
  - webpack@5.102.1
`,
        status: "planned",
      });
      expect(editor).toHaveBeenCalledExactlyOnceWith({
        lines: manifest.trimEnd().split("\n"),
        reason:
          "a comment describes entries of which only some are removed: line 2",
        selectors: ["next@16.3.8"],
      });
      expect(github.writes).toStrictEqual([]);
    });

    it("rejects an edit that deletes an entry that stays", async () => {
      const github = fake({ manifest });

      await expect(
        removeExpiredReleaseAgeExclusions({
          ...github.options,
          editor: () => Promise.resolve({ lineNumbers: [3, 4], model: MODEL }),
          now: AFTER_EXPIRY,
        })
      ).rejects.toThrow(
        "the model's edit of pnpm-workspace.yaml is wrong: minimumReleaseAgeExclude should list"
      );
      expect(github.writes).toStrictEqual([]);
    });

    it("discloses the model in the commit and the pull request", async () => {
      const github = fake({ manifest });

      await removeExpiredReleaseAgeExclusions({
        ...github.options,
        editor: () => Promise.resolve({ lineNumbers: [3], model: MODEL }),
        now: AFTER_EXPIRY,
      });

      // The trailer ends both, after a blank line.
      const trailer = ["", `Assisted-by: Chachamaru:${MODEL}`];
      const commit = commitSchema.parse(github.writes[1]?.body);
      const pullRequest = pullRequestSchema.parse(github.writes[3]?.body);

      expect(commit.message.split("\n").slice(-2)).toStrictEqual(trailer);
      expect(pullRequest.body.split("\n").slice(-2)).toStrictEqual(trailer);
      expect(pullRequest.body).toContain("a model chose the lines to delete");
    });

    const modelEdited = `minimumReleaseAgeExclude:
  # The Next.js 16.3.8 security release, and the webpack fix it needs.
  - webpack@5.102.1
`;

    it("leaves an open pull request whose commit names the model", async () => {
      const github = fake({
        headMessage: `chore(deps): remove expired minimumReleaseAgeExclude entries\n\nAssisted-by: Chachamaru:${MODEL}`,
        openPullRequest: modelEdited,
        manifest,
      });

      await expect(
        removeExpiredReleaseAgeExclusions({
          ...github.options,
          editor: neverCalled,
          now: AFTER_EXPIRY,
        })
      ).resolves.toMatchObject({ committed: false, editedBy: "model" });

      // The description it gets back names the model too.
      const [update] = github.writes;

      expect(update?.route).toBe(`PATCH ${repository}/pulls/120`);
      expect(
        pullRequestSchema.parse(update?.body).body.split("\n").at(-1)
      ).toBe(`Assisted-by: Chachamaru:${MODEL}`);
    });

    it("replaces an open pull request whose commit names no model", async () => {
      const github = fake({ manifest, openPullRequest: modelEdited });

      const editor = vi.fn<ExclusionEditor>(() =>
        Promise.resolve({ lineNumbers: [3], model: MODEL })
      );

      await removeExpiredReleaseAgeExclusions({
        ...github.options,
        editor,
        now: AFTER_EXPIRY,
      });

      expect(editor).toHaveBeenCalledOnce();
      expect(github.writes.map(({ route }) => route)).toContain(
        `POST ${repository}/git/commits`
      );
    });

    it("does not ask the editor again for a closed cleanup", async () => {
      const github = fake({ closedPullRequest: modelEdited, manifest });

      await expect(
        removeExpiredReleaseAgeExclusions({
          ...github.options,
          editor: neverCalled,
          now: AFTER_EXPIRY,
        })
      ).resolves.toMatchObject({ status: "declined" });
      expect(github.writes).toStrictEqual([]);
    });

    it("fails without an editor", async () => {
      const github = fake({ manifest });

      await expect(
        removeExpiredReleaseAgeExclusions({
          ...github.options,
          now: AFTER_EXPIRY,
        })
      ).rejects.toThrow("no editor was given");
    });
  });
});

describe(removeExpiredReleaseAgeExclusionsEverywhere, () => {
  const installationRepositories = [
    { archived: false, default_branch: "main", name: "website" },
    { archived: true, default_branch: "main", name: "old-site" },
    { archived: false, default_branch: "trunk", name: "publira" },
  ].map((installed) => ({ ...installed, owner: { login: "publira" } }));

  const appFetch = vi.fn<typeof fetch>((input) => {
    const url = new URL(String(input));

    const response = Response.json(
      url.pathname === "/app/installations"
        ? [{ id: 42, suspended_at: null }]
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

  it("runs on each unarchived repository and logs each outcome", async () => {
    const log = vi.fn<Log>();

    const job = vi.fn<typeof removeExpiredReleaseAgeExclusions>(({ repo }) =>
      repo === "website"
        ? Promise.reject(new Error("The registry is down"))
        : Promise.resolve({ reports: [], status: "nothing-expired" })
    );

    await removeExpiredReleaseAgeExclusionsEverywhere({ app, job, log });

    expect(
      job.mock.calls.map(([{ base, owner, repo }]) => ({ base, owner, repo }))
    ).toStrictEqual([
      { base: "main", owner: "publira", repo: "website" },
      { base: "trunk", owner: "publira", repo: "publira" },
    ]);

    const logged = {
      dryRun: false,
      installation: 42,
      job: "remove-expired-release-age-exclusions",
      owner: "publira",
    };

    expect(log.mock.calls.toSorted()).toStrictEqual([
      [
        "error",
        "Release age exclusion cleanup failed",
        {
          ...logged,
          error: "The registry is down",
          modelInvoked: false,
          repo: "website",
          status: undefined,
        },
      ],
      [
        "info",
        "Release age exclusions checked",
        {
          ...logged,
          committed: undefined,
          editedBy: undefined,
          expired: [],
          model: undefined,
          modelInvoked: false,
          pullRequest: undefined,
          pullRequestCreated: undefined,
          reason: undefined,
          repo: "publira",
          status: "nothing-expired",
        },
      ],
    ]);
  });

  it("plans each cleanup in a dry run", async () => {
    const log = vi.fn<Log>();

    const job = vi.fn<typeof removeExpiredReleaseAgeExclusions>(() =>
      Promise.resolve({ reports: [], status: "nothing-expired" })
    );

    await removeExpiredReleaseAgeExclusionsEverywhere({
      dryRun: true,
      app,
      job,
      log,
    });

    expect(job.mock.calls.map(([{ dryRun }]) => dryRun)).toStrictEqual([
      true,
      true,
    ]);
    expect(log).toHaveBeenCalledWith(
      "info",
      "Release age exclusions checked",
      expect.objectContaining({ dryRun: true })
    );
  });

  it("logs the entries, the model it asked, and the pull request it opened", async () => {
    const log = vi.fn<Log>();

    const editor = vi.fn<ExclusionEditor>(() =>
      Promise.resolve({
        lineNumbers: [2],
        model: "anthropic/claude-sonnet-5.5",
      })
    );

    const job = vi.fn<typeof removeExpiredReleaseAgeExclusions>(
      async ({ editor: given, repo }) => {
        // Only the website's cleanup needs the model this time.
        if (repo === "website") {
          await given?.({ lines: [], reason: "test", selectors: [] });
        }

        return repo === "website"
          ? {
              committed: true,
              editedBy: "model",
              expired: [
                {
                  availableAt: new Date("2026-10-01T08:00:00.000Z"),
                  selector: "next@16.3.8",
                },
                {
                  availableAt: new Date("2026-10-01T09:00:00.000Z"),
                  selector: "react@19.3.0",
                },
              ],
              model: "anthropic/claude-sonnet-5.5",
              pullRequest: {
                created: true,
                number: 120,
                url: "https://github.com/publira/website/pull/120",
              },
              status: "pull-request",
            }
          : {
              committed: false,
              editedBy: "model",
              expired: [
                {
                  availableAt: new Date("2026-10-01T08:00:00.000Z"),
                  selector: "next@16.3.8",
                },
              ],
              model: "anthropic/claude-sonnet-5.5",
              pullRequest: {
                created: false,
                number: 8,
                url: "https://github.com/publira/publira/pull/8",
              },
              status: "pull-request",
            };
      }
    );

    await removeExpiredReleaseAgeExclusionsEverywhere({
      app,
      editor,
      job,
      log,
    });

    expect(editor).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledWith(
      "info",
      "Release age exclusions checked",
      expect.objectContaining({
        committed: true,
        expired: ["next@16.3.8", "react@19.3.0"],
        model: "anthropic/claude-sonnet-5.5",
        modelInvoked: true,
        pullRequest: 120,
        pullRequestCreated: true,
        repo: "website",
      })
    );
    // The open pull request already held the model's edit.
    expect(log).toHaveBeenCalledWith(
      "info",
      "Release age exclusions checked",
      expect.objectContaining({
        committed: false,
        modelInvoked: false,
        pullRequest: 8,
        pullRequestCreated: false,
        repo: "publira",
      })
    );
  });

  it("tells whether the model was asked when the cleanup fails", async () => {
    const log = vi.fn<Log>();

    const editor = vi.fn<ExclusionEditor>(() =>
      Promise.reject(new Error("The operation was aborted due to timeout"))
    );

    const job = vi.fn<typeof removeExpiredReleaseAgeExclusions>(
      async ({ editor: given, repo }) => {
        if (repo === "website") {
          await given?.({ lines: [], reason: "test", selectors: [] });
        }

        throw new Error("The registry is down");
      }
    );

    await removeExpiredReleaseAgeExclusionsEverywhere({
      app,
      editor,
      job,
      log,
    });

    expect(log).toHaveBeenCalledWith(
      "error",
      "Release age exclusion cleanup failed",
      expect.objectContaining({
        error: "The operation was aborted due to timeout",
        modelInvoked: true,
        repo: "website",
      })
    );
    expect(log).toHaveBeenCalledWith(
      "error",
      "Release age exclusion cleanup failed",
      expect.objectContaining({
        error: "The registry is down",
        modelInvoked: false,
        repo: "publira",
      })
    );
  });

  it("logs a declined cleanup with its pull request", async () => {
    const log = vi.fn<Log>();

    const job = vi.fn<typeof removeExpiredReleaseAgeExclusions>(({ repo }) =>
      Promise.resolve(
        repo === "website"
          ? {
              expired: [
                {
                  availableAt: new Date("2026-10-01T08:00:00.000Z"),
                  selector: "next@16.3.8",
                },
              ],
              pullRequest: {
                number: 119,
                url: "https://github.com/publira/website/pull/119",
              },
              status: "declined",
            }
          : { reports: [], status: "nothing-expired" }
      )
    );

    await removeExpiredReleaseAgeExclusionsEverywhere({ app, job, log });

    expect(log).toHaveBeenCalledWith(
      "info",
      "Release age exclusions checked",
      expect.objectContaining({
        expired: ["next@16.3.8"],
        modelInvoked: false,
        pullRequest: 119,
        repo: "website",
        status: "declined",
      })
    );
  });
});
