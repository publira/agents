import { createGitHubClient } from "@publira/github";
import type { GitHubApp } from "@publira/github";
import { describe, expect, it, vi } from "vitest";

import type { Log } from "#runtime/log.ts";

import {
  releaseStaleClaim,
  releaseStaleClaimsEverywhere,
  summarizeReleaseStaleClaimResult,
} from "./release-stale-claims.ts";

const BOT = "chachamaru-bot[bot]";
const ISSUES = "/repos/publira/agents/issues";
const CLAIMED_AT = "2026-12-01T09:00:00Z";
const ASK_RUN = new Date("2026-12-09T01:00:00Z");
const RELEASE_RUN = new Date("2026-12-16T01:00:00Z");

const storedAssignees = { assignees: [{ login: "octocat" }] };

interface FakeComment {
  id: number;
  body: string;
  created_at: string;
  user: { login: string };
}

interface FakeState {
  now: Date;
  /** When the description was last edited. */
  bodyEditedAt: string | null;
  /** Runs after a comment is posted, before anything else is read. */
  onComment: () => void;
  /** Fails the update of an issue. */
  refuseUpdate: boolean;
}

const storedIssue = (number = 51) => ({
  assignees: [{ login: "octocat" }],
  repository_url: "https://api.github.com/repos/publira/agents",
  state: "open",
  status: { category: "started", name: "In progress" },
  sub_issues_summary: { total: 0 },
  updated_at: CLAIMED_AT,
  number,
});

// Answers the GitHub API for publira/agents and stores what is written, at
// the time of the run.
const setup = ({
  issues = [storedIssue()],
  closingPullRequests = [],
}: {
  issues?: ReturnType<typeof storedIssue>[];
  closingPullRequests?: { state: string }[];
} = {}) => {
  const comments: FakeComment[] = [];
  const writes: string[] = [];

  const state: FakeState = {
    now: ASK_RUN,
    bodyEditedAt: null,
    onComment: () => {},
    refuseUpdate: false,
  };

  const addComment = (login: string, body: string) => {
    const at = state.now.toISOString();

    const comment = {
      body,
      created_at: at,
      id: comments.length + 1,
      user: { login },
    };

    comments.push(comment);

    for (const issue of issues) {
      issue.updated_at = at;
    }

    return comment;
  };

  const fetchImpl = vi.fn<typeof fetch>((input, init) => {
    const { pathname } = new URL(String(input));
    const method = init?.method ?? "GET";
    const route = `${method} ${pathname}`;

    const body =
      init?.body === undefined ? undefined : JSON.parse(String(init.body));

    const respond = () => {
      if (route === "POST /graphql") {
        return Response.json({
          data: {
            repository: {
              issue: {
                closedByPullRequestsReferences: { nodes: closingPullRequests },
                lastEditedAt: state.bodyEditedAt,
              },
            },
          },
        });
      }

      if (method !== "GET") {
        writes.push(route);
      }

      if (route === `GET ${ISSUES}`) {
        return Response.json(issues);
      }

      const { number, rest = "" } =
        /\/issues\/(?<number>\d+)(?<rest>\/\w+)?$/u.exec(pathname)?.groups ??
        {};

      const issue = issues.find((stored) => String(stored.number) === number);

      if (issue === undefined) {
        return Response.json({ message: "Not Found" }, { status: 404 });
      }

      if (rest === "/timeline") {
        return Response.json([
          { created_at: CLAIMED_AT, event: "assigned", id: 1 },
          ...comments.map((comment) => ({ ...comment, event: "commented" })),
        ]);
      }

      if (rest === "/comments" && method === "GET") {
        return Response.json(comments);
      }

      if (rest === "/comments") {
        const comment = addComment(BOT, body.body);
        state.onComment();

        return Response.json(comment, { status: 201 });
      }

      if (method === "PATCH") {
        if (state.refuseUpdate) {
          return Response.json({ message: "Server Error" }, { status: 500 });
        }

        issue.assignees = body.assignees.map((login: string) => ({ login }));
        issue.status = { category: "backlog", name: body.status };
      }

      return Response.json(issue);
    };

    const response = respond();
    Object.defineProperty(response, "url", { value: String(input) });

    return Promise.resolve(response);
  });

  const octokit = createGitHubClient({ fetch: fetchImpl });

  const run = (now: Date, dryRun = false) => {
    state.now = now;

    return releaseStaleClaim({
      author: BOT,
      issueNumber: 51,
      owner: "publira",
      repo: "agents",
      dryRun,
      now,
      octokit,
    });
  };

  return { addComment, comments, issues, octokit, run, state, writes };
};

describe(releaseStaleClaim, () => {
  it("asks the assignees of a stale claim once", async () => {
    const github = setup();

    await expect(github.run(ASK_RUN)).resolves.toStrictEqual({
      comment: { created: true, id: 1 },
      idleDays: 7,
      releaseOn: "2026-12-16",
      status: "asked",
    });
    expect(github.comments[0]?.body).toContain("@octocat");

    await expect(
      github.run(new Date("2026-12-10T01:00:00Z"))
    ).resolves.toMatchObject({ status: "left" });
    expect(github.comments).toHaveLength(1);
  });

  it("releases the issue once, on the day it named", async () => {
    const github = setup();
    await github.run(ASK_RUN);

    await expect(github.run(RELEASE_RUN)).resolves.toStrictEqual({
      comment: { created: true, id: 2 },
      idleDays: 14,
      releaseOn: "2026-12-16",
      status: "released",
    });
    expect(github.issues[0]).toMatchObject({
      assignees: [],
      status: { name: "Backlog" },
    });

    await expect(github.run(RELEASE_RUN)).resolves.toMatchObject({
      reason: "nobody is assigned",
      status: "left",
    });
    expect(github.comments).toHaveLength(2);
  });

  it("keeps the claim of an assignee who answered", async () => {
    const github = setup();
    await github.run(ASK_RUN);
    github.state.now = new Date("2026-12-12T00:00:00Z");
    github.addComment("octocat", "Still on it.");

    await expect(github.run(RELEASE_RUN)).resolves.toMatchObject({
      idleDays: 4,
      status: "left",
    });
    expect(github.comments).toHaveLength(2);
    expect(github.issues).toMatchObject([storedAssignees]);
  });

  it("leaves the issue to someone who acts right before the release", async () => {
    const github = setup();
    await github.run(ASK_RUN);

    github.state.onComment = () => {
      github.addComment("octocat", "Wait!");
    };

    await expect(github.run(RELEASE_RUN)).resolves.toMatchObject({
      comment: { created: true },
      status: "left",
    });
    expect(github.issues).toMatchObject([storedAssignees]);
  });

  it("leaves the issue to someone who edits its description meanwhile", async () => {
    const github = setup();
    await github.run(ASK_RUN);

    github.state.onComment = () => {
      github.state.bodyEditedAt = RELEASE_RUN.toISOString();
    };

    await expect(github.run(RELEASE_RUN)).resolves.toMatchObject({
      idleDays: 0,
      status: "left",
    });
    expect(github.issues).toMatchObject([storedAssignees]);
  });

  it("makes a release that failed in the next run, without a second comment", async () => {
    const github = setup();
    await github.run(ASK_RUN);
    github.state.refuseUpdate = true;

    await expect(github.run(RELEASE_RUN)).rejects.toMatchObject({
      status: 500,
    });

    github.state.refuseUpdate = false;

    await expect(
      github.run(new Date("2026-12-17T01:00:00Z"))
    ).resolves.toMatchObject({
      comment: { created: false, id: 2 },
      status: "released",
    });
    expect(github.comments).toHaveLength(2);
  });

  it("leaves an issue that an open pull request closes", async () => {
    const github = setup({ closingPullRequests: [{ state: "OPEN" }] });

    await expect(github.run(ASK_RUN)).resolves.toMatchObject({
      status: "left",
    });
    expect(github.writes).toStrictEqual([]);
  });

  it("leaves an issue that was transferred", async () => {
    const github = setup({
      issues: [
        {
          ...storedIssue(),
          repository_url: "https://api.github.com/repos/publira/publira",
        },
      ],
    });

    await expect(github.run(ASK_RUN)).resolves.toStrictEqual({
      reason: "it is deleted or transferred",
      status: "left",
    });
  });

  it("writes nothing in a dry run", async () => {
    const github = setup();

    await expect(github.run(ASK_RUN, true)).resolves.toStrictEqual({
      idleDays: 7,
      releaseOn: "2026-12-16",
      status: "would-ask",
    });
    expect(github.writes).toStrictEqual([]);

    await github.run(ASK_RUN);
    const written = github.writes.length;

    expect(
      summarizeReleaseStaleClaimResult(await github.run(RELEASE_RUN, true))
    ).toStrictEqual({
      comment: undefined,
      commentCreated: undefined,
      idleDays: 14,
      modelInvoked: false,
      reason: undefined,
      releaseOn: "2026-12-16",
      status: "would-release",
    });
    expect(github.writes).toHaveLength(written);
  });
});

describe(releaseStaleClaimsEverywhere, () => {
  const start = ASK_RUN.getTime();

  const sweep = async (
    issues: ReturnType<typeof storedIssue>[],
    overrides: Partial<Parameters<typeof releaseStaleClaimsEverywhere>[0]> = {}
  ) => {
    const { octokit } = setup({ issues });

    // The App's own client lists the installation and its repositories.
    const appOctokit = createGitHubClient({
      fetch: (input) => {
        const { pathname } = new URL(String(input));

        const response = Response.json(
          pathname === "/app/installations"
            ? [{ id: 1, suspended_at: null }]
            : {
                repositories: ["agents", "archived"].map((name) => ({
                  archived: name === "archived",
                  default_branch: "main",
                  owner: { login: "publira" },
                  name,
                })),
                total_count: 2,
              }
        );

        Object.defineProperty(response, "url", { value: String(input) });

        return Promise.resolve(response);
      },
    });

    let listed = false;

    const app: GitHubApp = {
      getBotLogin: () => Promise.resolve(BOT),
      getInstallationOctokit: () => {
        // The first request is for the installation's repositories.
        const client = listed ? octokit : appOctokit;
        listed = true;

        return Promise.resolve(client);
      },
      getRepositoryOctokit: () => Promise.resolve(octokit),
      octokit: appOctokit,
    };

    const job = vi.fn<typeof releaseStaleClaim>(() =>
      Promise.resolve({ reason: "", status: "left" })
    );

    const log = vi.fn<Log>();

    await releaseStaleClaimsEverywhere({
      deadline: start + 800_000,
      now: () => start,
      random: () => 0,
      app,
      job,
      log,
      ...overrides,
    });

    return {
      evaluated: job.mock.calls.map(([{ issueNumber }]) => issueNumber),
      log,
    };
  };

  it("evaluates only the claimed issues, the long unchanged ones first", async () => {
    const { evaluated, log } = await sweep([
      // Such as one whose release failed after its comment.
      { ...storedIssue(4), updated_at: "2026-12-08T00:00:00Z" },
      storedIssue(1),
      { ...storedIssue(2), sub_issues_summary: { total: 1 } },
      { ...storedIssue(3), status: { category: "started", name: "In review" } },
      { ...storedIssue(5), assignees: [] },
    ]);

    expect(evaluated).toStrictEqual([1, 4]);
    expect(log).toHaveBeenLastCalledWith(
      "info",
      "Issue claims evaluated",
      expect.objectContaining({ candidates: 2, evaluated: 2 })
    );
  });

  it("evaluates no more issues than the limit, from a random one on", async () => {
    const { evaluated } = await sweep([1, 2, 3].map(storedIssue), {
      limit: 2,
      random: () => 2,
    });

    expect(evaluated).toStrictEqual([3, 1]);
  });

  it("starts no evaluation that may outlast the function", async () => {
    const { evaluated } = await sweep([storedIssue()], {
      deadline: start + 60_000,
    });

    expect(evaluated).toStrictEqual([]);
  });

  it("goes on after an issue that fails", async () => {
    const job = vi.fn<typeof releaseStaleClaim>(() =>
      Promise.reject(new Error("Server Error"))
    );

    const { log } = await sweep([1, 2].map(storedIssue), { job });

    expect(job).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledWith(
      "error",
      "Issue claim evaluation failed",
      expect.objectContaining({ error: "Server Error", issue: 2 })
    );
  });
});
