import { createGitHubClient } from "@publira/github";
import { describe, expect, it, vi } from "vitest";

import {
  startParentIssue,
  summarizeStartParentIssueResult,
} from "./start-parent-issue.ts";

const ISSUE = "/repos/publira/publira/issues/3408";

const status = (name: string, category: string) => ({
  id: 1,
  category,
  name,
});

const BACKLOG = status("Backlog", "backlog");
const IN_PROGRESS = status("In progress", "started");

interface Scenario {
  state?: string;
  /** The parent's status, `null` for none. */
  parentStatus?: ReturnType<typeof status> | null;
  subIssues?: readonly {
    state: string;
    status: ReturnType<typeof status> | null;
  }[];
  /** The status GitHub reports after the update, `null` when it ignored it. */
  savedStatus?: ReturnType<typeof status> | null;
}

// Answers the GitHub API for publira/publira#3408, a parent issue, and
// records the writes.
const fakeGitHub = ({
  state = "open",
  parentStatus = BACKLOG,
  subIssues = [
    { state: "open", status: status("Todo", "planned") },
    { state: "open", status: status("In review", "started") },
  ],
  savedStatus = IN_PROGRESS,
}: Scenario = {}) => {
  const routes: string[] = [];
  const writes: { route: string; body: unknown }[] = [];

  const fetchImpl = vi.fn<typeof fetch>((input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const route = `${method} ${url.pathname}`;

    routes.push(route);

    if (method !== "GET") {
      writes.push({ body: JSON.parse(String(init?.body)), route });
    }

    const respond = () => {
      switch (route) {
        case `GET ${ISSUE}`: {
          return Response.json({ number: 3408, status: parentStatus, state });
        }

        case `GET ${ISSUE}/sub_issues`: {
          return Response.json(subIssues);
        }

        case `PATCH ${ISSUE}`: {
          return Response.json({ number: 3408, status: savedStatus, state });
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

const options = { issueNumber: 3408, owner: "publira", repo: "publira" };

describe(startParentIssue, () => {
  it("moves an issue with a started sub-issue to In progress", async () => {
    const github = fakeGitHub();

    await expect(
      startParentIssue({ ...options, octokit: github.octokit })
    ).resolves.toStrictEqual({ status: "started", subIssues: 2 });
    expect(github.writes).toStrictEqual([
      { body: { status: "In progress" }, route: `PATCH ${ISSUE}` },
    ]);
  });

  it("starts an issue without a status", async () => {
    const github = fakeGitHub({ parentStatus: null });

    await expect(
      startParentIssue({ ...options, octokit: github.octokit })
    ).resolves.toStrictEqual({ status: "started", subIssues: 2 });
  });

  it("changes nothing in a dry run", async () => {
    const github = fakeGitHub();

    await expect(
      startParentIssue({ ...options, dryRun: true, octokit: github.octokit })
    ).resolves.toStrictEqual({ status: "would-start", subIssues: 2 });
    expect(github.writes).toStrictEqual([]);
  });

  it("leaves an issue whose sub-issues are not started", async () => {
    const github = fakeGitHub({
      subIssues: [
        { state: "closed", status: status("Not planned", "not_planned") },
        { state: "open", status: null },
      ],
    });

    await expect(
      startParentIssue({ ...options, octokit: github.octokit })
    ).resolves.toStrictEqual({
      reason: "none of its 2 sub-issues is started",
      status: "left",
    });
    expect(github.writes).toStrictEqual([]);
  });

  it("leaves an issue whose sub-issues are all closed to the close", async () => {
    const github = fakeGitHub({
      subIssues: [{ state: "closed", status: status("Done", "completed") }],
    });

    await expect(
      startParentIssue({ ...options, octokit: github.octokit })
    ).resolves.toStrictEqual({
      reason: "all of its sub-issues are closed",
      status: "left",
    });
    expect(github.writes).toStrictEqual([]);
  });

  it.each([
    ["in progress", "open", IN_PROGRESS, "its status is already started"],
    ["closed", "closed", status("Done", "completed"), "it is closed"],
  ])(
    "leaves an issue already %s without listing its sub-issues",
    async (_, state, parentStatus, reason) => {
      const github = fakeGitHub({ parentStatus, state });

      await expect(
        startParentIssue({ ...options, octokit: github.octokit })
      ).resolves.toStrictEqual({ reason, status: "left" });
      expect(github.routes).toStrictEqual([`GET ${ISSUE}`]);
    }
  );

  it("reports a status GitHub did not save", async () => {
    const github = fakeGitHub({ savedStatus: null });

    await expect(
      startParentIssue({ ...options, octokit: github.octokit })
    ).resolves.toStrictEqual({
      reason: "GitHub did not save its status",
      status: "left",
    });
  });
});

describe(summarizeStartParentIssueResult, () => {
  it("names the fields of a result", () => {
    expect(
      summarizeStartParentIssueResult({ status: "started", subIssues: 2 })
    ).toStrictEqual({
      modelInvoked: false,
      reason: undefined,
      status: "started",
      subIssues: 2,
    });
  });
});
