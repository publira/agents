import { describe, expect, it } from "vitest";

import { createGitHubClient } from "./client.ts";
import { dynamic, fakeGitHub } from "./fake-github.ts";
import type { FakeRoute, Json } from "./fake-github.ts";
import {
  addIssueFieldValues,
  addIssueLabels,
  getIssueMetadataDefinitions,
  getIssueWithMetadata,
  listOpenIssuesWithMetadata,
  listRelatedIssues,
  setIssueMilestone,
  setIssueType,
} from "./issue-metadata.ts";

const REPOSITORY = "/repos/publira/agents";
const ISSUE = `${REPOSITORY}/issues/465`;
const location = { issueNumber: 465, owner: "publira", repo: "agents" };

const issueJson = (overrides: Record<string, Json | undefined> = {}) => ({
  body: null,
  created_at: "2026-12-23T01:05:54Z",
  issue_field_values: [],
  labels: [],
  milestone: null,
  number: 465,
  repository_url: "https://api.github.com/repos/publira/agents",
  state: "open",
  title: "Complete missing metadata",
  type: null,
  ...overrides,
});

const priority = {
  data_type: "single_select",
  issue_field_id: 1,
  issue_field_name: "Priority",
  node_id: "V1",
  single_select_option: { color: "red", id: 11, name: "High" },
  value: 11,
};

const setup = (routes: Record<string, FakeRoute>) => {
  const github = fakeGitHub(routes);

  return {
    github,
    octokit: createGitHubClient({
      fetch: github.fetch,
      requestPolicy: { retries: 0 },
    }),
  };
};

const forbidden = () =>
  Response.json(
    { message: "Resource not accessible by integration" },
    { status: 403 }
  );

describe(getIssueWithMetadata, () => {
  it("reads the metadata, with falsy field values", async () => {
    const { github, octokit } = setup({
      [`GET ${ISSUE}`]: issueJson({
        body: "Text",
        issue_field_values: [
          priority,
          { issue_field_id: 2, issue_field_name: "Estimate", value: 0 },
          {
            issue_field_id: 3,
            issue_field_name: "Areas",
            multi_select_options: [{ name: "API" }, { name: "Web" }],
            value: null,
          },
        ],
        labels: [{ name: "security" }],
        milestone: { number: 3, title: "v1" },
        type: { name: "Feature" },
      }),
    });

    await expect(
      getIssueWithMetadata(octokit, location)
    ).resolves.toStrictEqual({
      ...location,
      body: "Text",
      createdAt: new Date("2026-12-23T01:05:54Z"),
      fieldValues: [
        { fieldId: 1, name: "Priority", value: "High" },
        { fieldId: 2, name: "Estimate", value: "0" },
        { fieldId: 3, name: "Areas", value: "API, Web" },
      ],
      isPullRequest: false,
      labels: ["security"],
      milestone: { number: 3, title: "v1" },
      state: "open",
      title: "Complete missing metadata",
      type: "Feature",
    });
    expect(github.requests).toHaveLength(1);
  });

  it("reads the field values on their own when the issue leaves them out", async () => {
    const { octokit } = setup({
      [`GET ${ISSUE}`]: issueJson({ issue_field_values: undefined }),
      [`GET ${ISSUE}/issue-field-values`]: [priority],
    });

    await expect(
      getIssueWithMetadata(octokit, location)
    ).resolves.toStrictEqual(
      expect.objectContaining({
        fieldValues: [{ fieldId: 1, name: "Priority", value: "High" }],
      })
    );
  });

  it("returns undefined for an issue that was transferred", async () => {
    const { octokit } = setup({
      // What GitHub answers once `fetch` followed its redirect.
      [`GET ${ISSUE}`]: issueJson({
        number: 9,
        repository_url: "https://api.github.com/repos/publira/publira",
      }),
    });

    await expect(
      getIssueWithMetadata(octokit, location)
    ).resolves.toBeUndefined();
  });

  it("returns undefined for a deleted issue", async () => {
    const { octokit } = setup({});

    await expect(
      getIssueWithMetadata(octokit, location)
    ).resolves.toBeUndefined();
  });
});

describe(listOpenIssuesWithMetadata, () => {
  it("lists the open issues without the pull requests", async () => {
    const { github, octokit } = setup({
      [`GET ${REPOSITORY}/issues`]: [
        issueJson(),
        issueJson({ number: 466, pull_request: { url: "" } }),
      ],
    });

    const issues = await listOpenIssuesWithMetadata(octokit, location);

    expect(issues.map(({ issueNumber }) => issueNumber)).toStrictEqual([465]);
    expect(github.requests[0]?.url.searchParams.get("state")).toBe("open");
  });

  it("reads the field values the list leaves out", async () => {
    const { octokit } = setup({
      [`GET ${ISSUE}/issue-field-values`]: [priority],
      [`GET ${REPOSITORY}/issues`]: [
        issueJson({ issue_field_values: undefined }),
      ],
    });

    await expect(
      listOpenIssuesWithMetadata(octokit, location)
    ).resolves.toStrictEqual([
      expect.objectContaining({
        fieldValues: [{ fieldId: 1, name: "Priority", value: "High" }],
      }),
    ]);
  });

  it("lists nothing where issues are turned off", async () => {
    const { octokit } = setup({
      [`GET ${REPOSITORY}/issues`]: Response.json(
        { message: "Issues are disabled for this repo" },
        { status: 410 }
      ),
    });

    await expect(
      listOpenIssuesWithMetadata(octokit, location)
    ).resolves.toStrictEqual([]);
  });
});

describe(getIssueMetadataDefinitions, () => {
  const routes = {
    "GET /orgs/publira/issue-fields": [
      {
        data_type: "single_select",
        description: "How soon",
        id: 1,
        name: "Priority",
        node_id: "F1",
        options: [{ description: null, id: 11, name: "High" }],
      },
      { data_type: "date", id: 2, name: "Target date", node_id: "F2" },
      { data_type: "iteration", id: 3, name: "Sprint", node_id: "F3" },
    ],
    [`GET ${REPOSITORY}/issue-types`]: [
      { description: "A bug", id: 1, is_enabled: true, name: "Bug" },
      { description: null, id: 2, is_enabled: false, name: "Old" },
    ],
    [`GET ${REPOSITORY}/labels`]: [
      { archived_at: null, description: "Security related", name: "security" },
      { archived_at: "2026-01-01T00:00:00Z", description: null, name: "old" },
    ],
    [`GET ${REPOSITORY}/milestones`]: [
      { description: "", due_on: null, number: 3, title: "v1" },
    ],
    "POST /graphql": {
      data: {
        repository: {
          issueTypes: {
            nodes: [
              { name: "Bug", pinnedFields: [{ id: "F1" }] },
              { name: "Old", pinnedFields: null },
            ],
          },
          pinnedIssueFields: { nodes: [{ id: "F2" }] },
        },
      },
    },
  } satisfies Record<string, FakeRoute>;

  it("reads what can be assigned, and where the fields apply", async () => {
    const { github, octokit } = setup(routes);

    await expect(
      getIssueMetadataDefinitions(octokit, location)
    ).resolves.toStrictEqual({
      fields: [
        {
          dataType: "single_select",
          description: "How soon",
          id: 1,
          name: "Priority",
          options: [{ description: undefined, name: "High" }],
          pinnedToTypes: ["Bug"],
          pinnedWithoutType: false,
        },
        {
          dataType: "date",
          description: undefined,
          id: 2,
          name: "Target date",
          options: [],
          pinnedToTypes: [],
          pinnedWithoutType: true,
        },
      ],
      labels: [{ description: "Security related", name: "security" }],
      milestones: [
        { description: "", dueOn: undefined, number: 3, title: "v1" },
      ],
      types: [{ description: "A bug", name: "Bug" }],
    });

    const milestones = github.requests.find(({ url }) =>
      url.pathname.endsWith("/milestones")
    );

    expect(milestones?.url.searchParams.get("state")).toBe("open");
  });

  it("leaves out what the App may not read", async () => {
    const { octokit } = setup({
      ...routes,
      "GET /orgs/publira/issue-fields": forbidden(),
      [`GET ${REPOSITORY}/issue-types`]: forbidden(),
    });

    const definitions = await getIssueMetadataDefinitions(octokit, location);

    expect(definitions.fields).toBeUndefined();
    expect(definitions.types).toBeUndefined();
    expect(definitions.milestones).toHaveLength(1);
  });

  it("leaves out the fields when it cannot tell where they apply", async () => {
    const { octokit } = setup({
      ...routes,
      "POST /graphql": {
        data: { repository: null },
        errors: [{ message: "Resource not accessible by integration" }],
      },
    });

    const definitions = await getIssueMetadataDefinitions(octokit, location);

    expect(definitions.fields).toBeUndefined();
    expect(definitions.types).toHaveLength(1);
  });

  it("fails on another error", async () => {
    const { octokit } = setup({
      ...routes,
      [`GET ${REPOSITORY}/issue-types`]: Response.json(
        { message: "Server Error" },
        { status: 502 }
      ),
    });

    await expect(
      getIssueMetadataDefinitions(octokit, location)
    ).rejects.toThrow("Server Error");
  });
});

describe(listRelatedIssues, () => {
  it("leaves out the issues of a private repository", async () => {
    const elsewhere = (repo: string, number: number) =>
      issueJson({
        number,
        repository_url: `https://api.github.com/repos/publira/${repo}`,
      });

    const { github, octokit } = setup({
      [`GET ${ISSUE}/dependencies/blocked_by`]: [
        elsewhere("secret", 1),
        elsewhere("hidden", 2),
        elsewhere("publira", 3),
      ],
      [`GET ${ISSUE}/dependencies/blocking`]: [],
      [`GET ${ISSUE}/parent`]: elsewhere("publira", 3408),
      [`GET ${ISSUE}/sub_issues`]: [issueJson({ number: 470 })],
      [`GET ${REPOSITORY}/issues/52`]: issueJson({ number: 52 }),
      "GET /repos/publira/publira": { private: false },
      "GET /repos/publira/secret": { private: true },
    });

    const related = await listRelatedIssues(octokit, {
      ...location,
      limit: 5,
      mentions: [52, 404],
    });

    expect(
      related.map(({ issue, relation }) => [
        relation,
        issue.repo,
        issue.issueNumber,
      ])
    ).toStrictEqual([
      ["parent", "publira", 3408],
      ["sub-issue", "agents", 470],
      ["blocked-by", "publira", 3],
      ["mentioned", "agents", 52],
    ]);
    expect(
      github.routes.filter((route) => route === "GET /repos/publira/publira")
    ).toHaveLength(1);
  });
});

describe("the writes", () => {
  it("sets the type and the milestone", async () => {
    const { github, octokit } = setup({
      [`PATCH ${ISSUE}`]: dynamic(() =>
        issueJson({
          milestone: { number: 3, title: "v1" },
          type: { name: "Bug" },
        })
      ),
    });

    await setIssueType(octokit, { ...location, type: "Bug" });
    await setIssueMilestone(octokit, { ...location, milestone: 3 });

    expect(github.requests.map(({ body }) => body)).toStrictEqual([
      { type: "Bug" },
      { milestone: 3 },
    ]);
  });

  it("fails when GitHub drops the change", async () => {
    const { octokit } = setup({
      [`PATCH ${ISSUE}`]: dynamic(() => issueJson()),
      [`POST ${ISSUE}/issue-field-values`]: [],
    });

    await expect(
      setIssueType(octokit, { ...location, type: "Bug" })
    ).rejects.toThrow("GitHub did not save the type");
    await expect(
      setIssueMilestone(octokit, { ...location, milestone: 3 })
    ).rejects.toThrow("GitHub did not save the milestone");
    await expect(
      addIssueFieldValues(octokit, {
        ...location,
        values: [{ fieldId: 1, value: "High" }],
      })
    ).rejects.toThrow("GitHub did not save the field values");
  });

  it("adds field values and labels to the ones there are", async () => {
    const { github, octokit } = setup({
      [`POST ${ISSUE}/issue-field-values`]: [priority],
      [`POST ${ISSUE}/labels`]: [{ name: "security" }],
    });

    await addIssueFieldValues(octokit, {
      ...location,
      values: [{ fieldId: 1, value: "High" }],
    });
    await addIssueLabels(octokit, { ...location, labels: ["security"] });

    expect(github.requests.map(({ body }) => body)).toStrictEqual([
      { issue_field_values: [{ field_id: 1, value: "High" }] },
      { labels: ["security"] },
    ]);
  });

  it("never sends an empty list, which would clear the field values", async () => {
    const { github, octokit } = setup({});

    await addIssueFieldValues(octokit, { ...location, values: [] });
    await addIssueLabels(octokit, { ...location, labels: [] });

    expect(github.requests).toStrictEqual([]);
  });
});
