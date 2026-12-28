import { createGitHubClient } from "@publira/github";
import type { GitHubApp } from "@publira/github";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import type { Log } from "#runtime/log.ts";

import { cleanupInactiveBranches } from "./cleanup-inactive-branches.ts";

const TIP = "a".repeat(40);
const DEFAULT = "b".repeat(40);
const ZERO = "0".repeat(40);
const BRANCH = "topic";
const BRANCH_REF = "refs/heads/topic";
const BACKUP = `refs/chachamaru/branch-backups/42-${TIP}`;
const REPO_ID = "the-repository";
const ROOT = "/repos/acme/project";

const activity = {
  after: TIP,
  id: 42,
  ref: BRANCH_REF,
  timestamp: "2026-12-20T00:00:00Z",
};

const commit = (oid: string) => ({ __typename: "Commit", oid });

const emptyConnection = {
  nodes: [],
  pageInfo: { endCursor: null, hasNextPage: false },
  totalCount: 0,
};

const linkedConnection = {
  ...emptyConnection,
  nodes: [
    {
      id: "link",
      ref: { name: BRANCH, prefix: "refs/heads/", repository: { id: REPO_ID } },
    },
  ],
  totalCount: 1,
};

interface Scenario {
  activity: typeof activity;
  compareStatus: string;
  config: string | undefined;
  createBackupFails: boolean;
  legacyAllowsDeletion: boolean | undefined;
  stateSha: string | null;
  defaultSha: string;
  issuePage: "empty" | "linked" | "incomplete";
  prBase: boolean;
  prHead: boolean;
  rules: string[];
  refExists: boolean;
}

const graphqlRequest = z.object({
  query: z.string(),
  variables: z.record(z.string(), z.unknown()).optional(),
});

const repoState = (defaultSha: string) => ({
  defaultBranchRef: { name: "main", target: commit(defaultSha) },
  id: REPO_ID,
  isArchived: false,
});

const setup = (
  overrides: Partial<Scenario> = {},
  getRepositoryOctokit = vi.fn<GitHubApp["getRepositoryOctokit"]>()
) => {
  const fixture: Scenario = {
    activity,
    compareStatus: "ahead",
    config: "issueRepositories: []",
    createBackupFails: false,
    defaultSha: DEFAULT,
    issuePage: "empty",
    legacyAllowsDeletion: undefined,
    prBase: false,
    prHead: false,
    refExists: true,
    rules: [],
    stateSha: TIP,
    ...overrides,
  };

  const log = vi.fn<Log>();
  const mutations: unknown[] = [];
  const requests: string[] = [];

  const graphql = ({ query, variables }: z.infer<typeof graphqlRequest>) => {
    if (query.includes("mutation")) {
      mutations.push(variables?.input);

      if (fixture.createBackupFails) {
        return { errors: [{ message: "Cannot create backup" }] };
      }

      fixture.refExists = false;

      return { data: { updateRefs: { clientMutationId: null } } };
    }

    if (query.includes("issues(first:")) {
      const counts =
        fixture.issuePage === "incomplete" ? { totalCount: 1 } : {};

      const linked = fixture.issuePage === "linked";

      const issues = linked
        ? {
            ...emptyConnection,
            nodes: [{ id: "issue", linkedBranches: linkedConnection }],
            totalCount: 1,
          }
        : { ...emptyConnection, ...counts };

      return { data: { repository: { issues } } };
    }

    if (query.includes("associatedPullRequests")) {
      return {
        data: {
          repository: {
            ...repoState(fixture.defaultSha),
            pullRequests: { totalCount: Number(fixture.prBase) },
            ref:
              fixture.stateSha === null
                ? null
                : {
                    associatedPullRequests: {
                      totalCount: Number(fixture.prHead),
                    },
                    branchProtectionRule:
                      fixture.legacyAllowsDeletion === undefined
                        ? null
                        : { allowsDeletions: fixture.legacyAllowsDeletion },
                    name: BRANCH,
                    refUpdateRule: null,
                    target: commit(fixture.stateSha),
                  },
          },
        },
      };
    }

    return { data: { repository: repoState(DEFAULT) } };
  };

  const respond = (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const { pathname, searchParams } = new URL(String(input));
    requests.push(pathname);

    switch (decodeURIComponent(pathname)) {
      case "/graphql": {
        const raw: unknown = JSON.parse(z.string().parse(init?.body));

        return Response.json(graphql(graphqlRequest.parse(raw)));
      }

      case `${ROOT}/contents/.chachamaru/branch-cleanup.yml`: {
        expect(searchParams.get("ref")).toBe(DEFAULT);

        return fixture.config === undefined
          ? new Response(null, { status: 404 })
          : Response.json({
              content: Buffer.from(fixture.config).toString("base64"),
              encoding: "base64",
              size: Buffer.byteLength(fixture.config),
              type: "file",
            });
      }

      case `${ROOT}/branches`: {
        return Response.json(
          fixture.refExists ? [{ commit: { sha: TIP }, name: BRANCH }] : []
        );
      }

      case `${ROOT}/branches/${BRANCH}`: {
        return Response.json({
          commit: { sha: TIP },
          name: BRANCH,
          protection: { enabled: fixture.legacyAllowsDeletion !== undefined },
        });
      }

      case `${ROOT}/rules/branches/${BRANCH}`: {
        return Response.json(fixture.rules.map((type) => ({ type })));
      }

      case `${ROOT}/activity`: {
        return Response.json([
          searchParams.has("ref") ? fixture.activity : activity,
        ]);
      }

      case `${ROOT}/compare/${TIP}...${DEFAULT}`: {
        return Response.json({ status: fixture.compareStatus });
      }

      default: {
        throw new Error(`Unexpected GitHub path: ${pathname}`);
      }
    }
  };

  const octokit = createGitHubClient({
    fetch: (input, init) => Promise.resolve(respond(input, init)),
    requestPolicy: { retries: 0 },
  });

  const run = (dryRun = false) =>
    cleanupInactiveBranches({
      dryRun,
      getRepositoryOctokit,
      log,
      octokit,
      now: Date.parse("2026-12-27T00:00:00Z"),
      owner: "acme",
      repo: "project",
      signal: new AbortController().signal,
    });

  return { fixture, log, mutations, requests, run };
};

describe(cleanupInactiveBranches, () => {
  it("deletes an inactive, reachable branch with a guarded mutation and does not repeat it", async () => {
    const { mutations, run } = setup({ rules: ["required_signatures"] });
    await run();
    await run();

    expect(mutations).toStrictEqual([
      {
        refUpdates: [{ afterOid: ZERO, beforeOid: TIP, name: BRANCH_REF }],
        repositoryId: REPO_ID,
      },
    ]);
  });

  it("creates a durable backup and deletes the old ref in the same transaction", async () => {
    const { log, mutations, run } = setup({ compareStatus: "diverged" });
    await run();

    expect(mutations).toStrictEqual([
      {
        refUpdates: [
          { afterOid: TIP, beforeOid: ZERO, name: BACKUP },
          { afterOid: ZERO, beforeOid: TIP, name: BRANCH_REF },
        ],
        repositoryId: REPO_ID,
      },
    ]);
    expect(log).toHaveBeenCalledWith(
      "info",
      "Branch deleted",
      expect.objectContaining({ backupRef: BACKUP, status: "deleted" })
    );
  });

  it("never falls back or retries when GitHub rejects the backup transaction", async () => {
    const { fixture, log, mutations, run } = setup({
      compareStatus: "behind",
      createBackupFails: true,
    });

    await run();

    expect(mutations).toHaveLength(1);
    expect(fixture.refExists).toBeTruthy();
    expect(log).toHaveBeenCalledWith(
      "warn",
      "Guarded branch cleanup was not confirmed",
      expect.objectContaining({ backupRef: BACKUP })
    );
  });

  it("logs the planned backup in a dry run without sending a mutation", async () => {
    const { log, mutations, run } = setup({ compareStatus: "behind" });
    await run(true);

    expect(mutations).toStrictEqual([]);
    expect(log).toHaveBeenCalledWith(
      "info",
      "Branch would be deleted",
      expect.objectContaining({ backupRef: BACKUP })
    );
  });

  it("checks external issue sources with their own installation and keeps a linked branch", async () => {
    const issueFetch = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        data: {
          repository: {
            issues: {
              ...emptyConnection,
              nodes: [
                { id: "external-issue", linkedBranches: linkedConnection },
              ],
              totalCount: 1,
            },
          },
        },
      })
    );

    const getRepositoryOctokit = vi
      .fn<GitHubApp["getRepositoryOctokit"]>()
      .mockResolvedValue(createGitHubClient({ fetch: issueFetch }));

    const { mutations, run } = setup(
      {
        config: "issueRepositories: [other-account/issue-tracker]",
      },
      getRepositoryOctokit
    );

    await run();

    expect(getRepositoryOctokit).toHaveBeenCalledExactlyOnceWith({
      owner: "other-account",
      repo: "issue-tracker",
    });
    expect(issueFetch).toHaveBeenCalledOnce();
    expect(mutations).toHaveLength(0);
  });

  it("keeps existing branches when a configured external installation is inaccessible", async () => {
    const getRepositoryOctokit = vi
      .fn<GitHubApp["getRepositoryOctokit"]>()
      .mockRejectedValue(new Error("Installation not available"));

    const { mutations, run } = setup(
      {
        config: "issueRepositories: [other-account/issue-tracker]",
      },
      getRepositoryOctokit
    );

    await expect(run()).rejects.toThrow("Installation not available");
    expect(mutations).toHaveLength(0);
  });

  it.each<[string, Partial<Scenario>]>([
    ["no repository opt-in", { config: undefined }],
    ["an invalid opt-in", { config: "issueRepositories: unknown" }],
    [
      "an excluded branch",
      { config: "issueRepositories: []\nexclude: [topic]" },
    ],
    ["an open or draft PR base", { prBase: true }],
    ["an open or draft PR head", { prHead: true }],
    ["a linked issue", { issuePage: "linked" }],
    ["an incomplete issue list", { issuePage: "incomplete" }],
    ["a deletion ruleset", { rules: ["deletion", "required_signatures"] }],
    [
      "classic protection prohibiting deletion",
      { legacyAllowsDeletion: false },
    ],
    ["a changed default tip", { defaultSha: "c".repeat(40) }],
    ["a moved ref", { stateSha: "c".repeat(40) }],
    ["an already deleted ref", { stateSha: null }],
    [
      "a push or recreation at the same SHA",
      { activity: { ...activity, id: 43 } },
    ],
    [
      "recent activity",
      { activity: { ...activity, timestamp: "2026-12-26T00:00:00Z" } },
    ],
    ["an unknown ancestry result", { compareStatus: "unknown" }],
  ])("keeps branches with %s", async (_label, scenario) => {
    const { mutations, run } = setup(scenario);
    await run();

    expect(mutations).toStrictEqual([]);
  });
});
