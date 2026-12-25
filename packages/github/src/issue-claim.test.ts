import { describe, expect, it } from "vitest";

import { createGitHubClient } from "./client.ts";
import { fakeGitHub } from "./fake-github.ts";
import type { FakeRoute, Json } from "./fake-github.ts";
import {
  getIssueClaim,
  hasOpenClosingPullRequest,
  listAssignedIssues,
  listIssueTimeline,
  releaseIssueClaim,
} from "./issue-claim.ts";

const REPOSITORY = "/repos/publira/agents";
const ISSUE = `${REPOSITORY}/issues/51`;
const location = { issueNumber: 51, owner: "publira", repo: "agents" };

const issue = {
  assignees: [{ login: "octocat" }],
  number: 51,
  repository_url: "https://api.github.com/repos/publira/agents",
  state: "open",
  status: { category: "started", id: 4, name: "In progress" },
  sub_issues_summary: { completed: 0, percent_completed: 0, total: 2 },
  updated_at: "2026-12-01T00:00:00Z",
};

const claim = {
  ...location,
  assignees: ["octocat"],
  state: "open",
  status: "In progress",
  subIssues: 2,
  updatedAt: new Date("2026-12-01T00:00:00Z"),
};

const setup = (routes: Record<string, FakeRoute>) => {
  const github = fakeGitHub(routes);

  return { github, octokit: createGitHubClient({ fetch: github.fetch }) };
};

describe(listAssignedIssues, () => {
  it("lists the open issues with an assignee, without pull requests", async () => {
    const { github, octokit } = setup({
      [`GET ${REPOSITORY}/issues`]: [
        issue,
        { ...issue, number: 52, pull_request: {} },
      ],
    });

    await expect(listAssignedIssues(octokit, location)).resolves.toStrictEqual([
      claim,
    ]);

    const query = github.requests[0]?.url.searchParams;

    expect(query?.get("assignee")).toBe("*");
    expect(query?.get("state")).toBe("open");
  });

  it("lists none in a repository without issues", async () => {
    const { octokit } = setup({
      [`GET ${REPOSITORY}/issues`]: Response.json(
        { message: "Issues are disabled for this repo" },
        { status: 410 }
      ),
    });

    await expect(listAssignedIssues(octokit, location)).resolves.toStrictEqual(
      []
    );
  });
});

describe(getIssueClaim, () => {
  it("reads who works on an issue", async () => {
    const { octokit } = setup({ [`GET ${ISSUE}`]: issue });

    await expect(getIssueClaim(octokit, location)).resolves.toStrictEqual(
      claim
    );
  });

  it("reads an issue without a status", async () => {
    const { octokit } = setup({ [`GET ${ISSUE}`]: { ...issue, status: null } });

    await expect(getIssueClaim(octokit, location)).resolves.toMatchObject({
      status: undefined,
    });
  });

  it.each<[string, Record<string, FakeRoute>]>([
    ["deleted", {}],
    [
      "transferred",
      {
        [`GET ${ISSUE}`]: {
          ...issue,
          repository_url: "https://api.github.com/repos/publira/publira",
        },
      },
    ],
  ])("returns undefined for a %s issue", async (_, routes) => {
    const { octokit } = setup(routes);

    await expect(getIssueClaim(octokit, location)).resolves.toBeUndefined();
  });
});

describe(listIssueTimeline, () => {
  it("reads the comments, the pull requests that refer to it, and the rest", async () => {
    const at = "2026-12-01T00:00:00Z";
    const source = { updated_at: "2026-12-03T00:00:00Z" };

    const { octokit } = setup({
      [`GET ${ISSUE}/timeline`]: [
        { created_at: at, event: "assigned", id: 1 },
        {
          body: "On it.",
          created_at: at,
          event: "commented",
          id: 2,
          user: { login: "octocat" },
        },
        {
          created_at: at,
          event: "cross-referenced",
          source: { issue: { ...source, pull_request: {} }, type: "issue" },
        },
        {
          created_at: at,
          event: "cross-referenced",
          source: { issue: source, type: "issue" },
        },
      ],
    });

    const entry = {
      at: new Date(at),
      comment: undefined,
      pullRequestUpdatedAt: undefined,
    };

    await expect(listIssueTimeline(octokit, location)).resolves.toStrictEqual([
      { ...entry, event: "assigned" },
      {
        ...entry,
        comment: { author: "octocat", body: "On it.", id: 2 },
        event: "commented",
      },
      {
        ...entry,
        event: "cross-referenced",
        pullRequestUpdatedAt: new Date(source.updated_at),
      },
      { ...entry, event: "cross-referenced" },
    ]);
  });
});

describe(hasOpenClosingPullRequest, () => {
  it.each<[boolean, Json]>([
    [true, { nodes: [null, { state: "OPEN" }] }],
    [false, { nodes: [{ state: "MERGED" }] }],
    [false, null],
  ])("tells %s", async (expected, closedByPullRequestsReferences) => {
    const { octokit } = setup({
      "POST /graphql": {
        data: { repository: { issue: { closedByPullRequestsReferences } } },
      },
    });

    await expect(hasOpenClosingPullRequest(octokit, location)).resolves.toBe(
      expected
    );
  });
});

describe(releaseIssueClaim, () => {
  const released = {
    ...issue,
    assignees: [],
    status: { category: "backlog", id: 2, name: "Backlog" },
  };

  it("removes the assignees and sets the status in one request", async () => {
    const { github, octokit } = setup({ [`PATCH ${ISSUE}`]: released });

    await releaseIssueClaim(octokit, { ...location, status: "Backlog" });

    expect(github.requests.map(({ body }) => body)).toStrictEqual([
      { assignees: [], status: "Backlog" },
    ]);
  });

  it.each([
    ["assignees", { ...released, assignees: issue.assignees }],
    ["status", { ...released, status: issue.status }],
  ])("fails when GitHub did not save the %s", async (_, response) => {
    const { octokit } = setup({ [`PATCH ${ISSUE}`]: response });

    await expect(
      releaseIssueClaim(octokit, { ...location, status: "Backlog" })
    ).rejects.toThrow("did not save");
  });
});
