import { describe, expect, it } from "vitest";

import { listCleanupActivity } from "./branch-cleanup.ts";
import { createGitHubClient } from "./client.ts";
import { hasIssueBranchLink } from "./linked-branches.ts";

const options = {
  owner: "acme",
  repo: "project",
  signal: new AbortController().signal,
};

const ref = "refs/heads/topic";

const sha = "a".repeat(40);
const at = "2026-12-20T00:00:00Z";

describe(listCleanupActivity, () => {
  it("finds branch tips across the repository's cursor pages without requesting each branch", async () => {
    const urls: URL[] = [];

    const octokit = createGitHubClient({
      fetch(input) {
        const url = new URL(String(input));
        urls.push(url);

        if (!url.searchParams.has("after")) {
          return Promise.resolve(
            Response.json(
              [{ after: sha, id: 3, ref: "refs/heads/other", timestamp: at }],
              {
                headers: {
                  link: '<https://api.github.com/repos/acme/project/activity?after=cursor>; rel="next"',
                },
              }
            )
          );
        }

        return Promise.resolve(
          Response.json([
            { ref, after: sha, id: 2, timestamp: at },
            { ref, after: "b".repeat(40), id: 1, timestamp: at },
          ])
        );
      },
    });

    const activity = await listCleanupActivity(octokit, {
      ...options,
      branches: ["topic"],
    });

    expect(activity.get("topic")).toStrictEqual({ at, headSha: sha, id: 2 });
    expect(urls.map((url) => url.searchParams.get("ref"))).toStrictEqual([
      null,
      null,
    ]);
  });
});

const link = {
  id: "linked-branch",
  ref: { name: "topic", prefix: "refs/heads/", repository: { id: "repo-id" } },
};

const done = { endCursor: null, hasNextPage: false };

describe(hasIssueBranchLink, () => {
  it("reads further pages of issues and of the issue's linked branches", async () => {
    const pages = [
      {
        repository: {
          issues: {
            nodes: [
              {
                id: "issue-1",
                linkedBranches: { nodes: [], pageInfo: done, totalCount: 0 },
              },
            ],
            pageInfo: { endCursor: "next-issue", hasNextPage: true },
            totalCount: 2,
          },
        },
      },
      {
        repository: {
          issues: {
            nodes: [
              {
                id: "issue-2",
                linkedBranches: {
                  nodes: [
                    {
                      ...link,
                      id: "other-link",
                      ref: {
                        ...link.ref,
                        repository: { id: "different-repo-id" },
                      },
                    },
                  ],
                  pageInfo: { endCursor: "next-link", hasNextPage: true },
                  totalCount: 2,
                },
              },
            ],
            pageInfo: done,
            totalCount: 2,
          },
        },
      },
      {
        node: {
          linkedBranches: { nodes: [link], pageInfo: done, totalCount: 2 },
        },
      },
    ];

    const octokit = createGitHubClient({
      fetch() {
        return Promise.resolve(Response.json({ data: pages.shift() }));
      },
    });

    await expect(
      hasIssueBranchLink(octokit, options, {
        branch: "topic",
        repositoryId: "repo-id",
        signal: options.signal,
      })
    ).resolves.toBeTruthy();
    expect(pages).toHaveLength(0);
  });
});
