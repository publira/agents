import { createGitHubClient } from "@publira/github";
import { describe, expect, it, vi } from "vitest";

import {
  labelAgentAssistedPullRequest,
  summarizeLabelAgentAssistedPullRequestResult,
} from "./label-agent-assisted-pull-request.ts";
import { readAgentAssistedPullRequest } from "./read-agent-assisted-pull-request.ts";

const REPOSITORY = "/repos/publira/agents";
const PULL = `${REPOSITORY}/pulls/70`;
const ISSUE_LABELS = `${REPOSITORY}/issues/70/labels`;

const ASSISTED =
  "feat: add a maintenance policy\n\nAssisted-by: Claude Code:claude-opus-5-5";

const UNASSISTED = "fix: handle a missing label";

interface Scenario {
  author?: string;
  draft?: boolean;
  messages?: readonly string[];
  /** How many commits it has; GitHub lists at most 250. */
  commitCount?: number;
  labels?: readonly string[];
  /** The repository's label, or `null` when it has none. */
  label?: { archived_at: string | null } | null;
  /** Whether the label is still on the pull request when it is removed. */
  removable?: boolean;
}

// Answers the GitHub API for publira/agents#70 and records the requests.
const fakeGitHub = ({
  author = "ykzts",
  draft = false,
  messages = [UNASSISTED, ASSISTED],
  commitCount = messages.length,
  labels = [],
  label = { archived_at: null },
  removable = true,
}: Scenario = {}) => {
  const routes: string[] = [];
  const writes: { route: string; body: unknown }[] = [];

  const fetchImpl = vi.fn<typeof fetch>((input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const route = `${method} ${url.pathname}`;
    routes.push(route);

    if (method !== "GET") {
      writes.push({
        body:
          init?.body === undefined ? undefined : JSON.parse(String(init.body)),
        route,
      });
    }

    const respond = () => {
      switch (route) {
        case `GET ${PULL}`: {
          return Response.json({
            draft,
            body: null,
            commits: commitCount,
            head: { sha: "head" },
            labels: labels.map((name) => ({ name })),
            number: 70,
            state: "open",
            user: { login: author },
          });
        }

        case `GET ${PULL}/commits`: {
          return Response.json(
            messages.map((message) => ({ commit: { message }, sha: "head" }))
          );
        }

        case `GET ${REPOSITORY}/labels/ai-assisted`: {
          return label === null
            ? Response.json({ message: "Not Found" }, { status: 404 })
            : Response.json({ ...label, name: "ai-assisted" });
        }

        case `POST ${ISSUE_LABELS}`: {
          return Response.json([{ name: "ai-assisted" }]);
        }

        case `DELETE ${ISSUE_LABELS}/ai-assisted`: {
          return removable
            ? Response.json([])
            : Response.json(
                { message: "Label does not exist" },
                { status: 404 }
              );
        }

        default: {
          return Response.json({ message: "Not Found" }, { status: 404 });
        }
      }
    };

    const response = respond();
    Object.defineProperty(response, "url", { value: url.href });

    return Promise.resolve(response);
  });

  return {
    octokit: createGitHubClient({ fetch: fetchImpl }),
    routes,
    writes,
  };
};

const location = { owner: "publira", pullNumber: 70, repo: "agents" };

// Reads the pull request as the webhook handler does, then runs the job.
const runLabel = async (
  octokit: ReturnType<typeof createGitHubClient>,
  dryRun = false
) =>
  labelAgentAssistedPullRequest({
    ...location,
    dryRun,
    octokit,
    pullRequest: await readAgentAssistedPullRequest(octokit, location),
  });

describe(labelAgentAssistedPullRequest, () => {
  it("labels a pull request whose commits disclose an agent", async () => {
    const github = fakeGitHub();

    await expect(runLabel(github.octokit)).resolves.toStrictEqual({
      commits: 2,
      status: "added",
    });
    expect(github.writes).toStrictEqual([
      { body: { labels: ["ai-assisted"] }, route: `POST ${ISSUE_LABELS}` },
    ]);
  });

  it("labels a Renovate pull request too", async () => {
    const github = fakeGitHub({ author: "renovate[bot]" });

    await expect(runLabel(github.octokit)).resolves.toStrictEqual({
      commits: 2,
      status: "added",
    });
  });

  it("takes the label off when no commit discloses an agent", async () => {
    const github = fakeGitHub({
      labels: ["ai-assisted"],
      messages: [UNASSISTED],
    });

    await expect(runLabel(github.octokit)).resolves.toStrictEqual({
      commits: 1,
      status: "removed",
    });
    expect(github.writes).toStrictEqual([
      { body: undefined, route: `DELETE ${ISSUE_LABELS}/ai-assisted` },
    ]);
  });

  it("accepts a label someone took off a moment before", async () => {
    const github = fakeGitHub({
      labels: ["ai-assisted"],
      messages: [UNASSISTED],
      removable: false,
    });

    await expect(runLabel(github.octokit)).resolves.toStrictEqual({
      commits: 1,
      reason: "the label is already gone",
      status: "left",
    });
  });

  it("keeps the label when GitHub does not list every commit", async () => {
    const github = fakeGitHub({
      commitCount: 300,
      labels: ["ai-assisted"],
      messages: [UNASSISTED],
    });

    await expect(runLabel(github.octokit)).resolves.toStrictEqual({
      commits: 1,
      reason: "GitHub lists only 1 of its 300 commits",
      status: "left",
    });
    expect(github.writes).toStrictEqual([]);
  });

  it.each<[string, Scenario, string]>([
    ["a draft", { draft: true }, "it is a draft"],
    [
      "a pull request in a repository without the label",
      { label: null },
      "the repository does not define the ai-assisted label",
    ],
    [
      "a pull request in a repository that archived the label",
      { label: { archived_at: "2026-10-09T00:00:00Z" } },
      "the repository archived the ai-assisted label",
    ],
    [
      "a pull request that is already labelled",
      { labels: ["ai-assisted"] },
      "it is already labelled",
    ],
  ])("leaves %s", async (_, scenario, reason) => {
    const github = fakeGitHub(scenario);

    await expect(runLabel(github.octokit)).resolves.toStrictEqual({
      commits: 2,
      status: "left",
      reason,
    });
    expect(github.writes).toStrictEqual([]);
  });

  it.each([
    ["add", {}, "would-add"],
    [
      "remove",
      { labels: ["ai-assisted"], messages: [UNASSISTED] },
      "would-remove",
    ],
  ])(
    "only tells what it would %s in a dry run",
    async (_, scenario, status) => {
      const github = fakeGitHub(scenario);

      await expect(runLabel(github.octokit, true)).resolves.toMatchObject({
        status,
      });
      expect(github.writes).toStrictEqual([]);
    }
  );
});

describe(summarizeLabelAgentAssistedPullRequestResult, () => {
  it("logs the decision without a model", () => {
    expect(
      summarizeLabelAgentAssistedPullRequestResult({
        commits: 3,
        reason: "it is a draft",
        status: "left",
      })
    ).toStrictEqual({
      commits: 3,
      modelInvoked: false,
      reason: "it is a draft",
      status: "left",
    });
  });
});
