import { createGitHubClient } from "@publira/github";
import { describe, expect, it, vi } from "vitest";

import {
  clearWaitingForReleaseLabels,
  summarizeWaitingForReleaseIssueResult,
  WAITING_FOR_RELEASE_CLEARED_MARKER,
  waitingForReleaseClearedComment,
} from "./clear-waiting-for-release-labels.ts";

const BOT = "chachamaru-bot[bot]";
const REPOSITORY = "/repos/publira/agents";
const TAGGED_AT = "2026-12-14T09:30:00Z";
const BEFORE = "2026-12-13T00:00:00Z";
const AFTER = "2026-12-14T12:00:00Z";

const release = {
  tag: "v1.2.0",
  url: "https://github.com/publira/agents/releases/tag/v1.2.0",
};

interface FakeIssue {
  number: number;
  /** When `waiting-for-release` was applied; never when undefined. */
  labeledAt?: string;
  pullRequest?: boolean;
  comments?: readonly { body: string; created_at: string }[];
  /** Someone took the label off before the bot did. */
  labelGone?: boolean;
  /** The status GitHub answers its events with, for a failure. */
  eventsStatus?: number;
}

// Answers the GitHub API for publira/agents, which published v1.2.0, and
// records the writes.
const fakeGitHub = (issues: readonly FakeIssue[]) => {
  const routes: string[] = [];
  const writes: { route: string; body: unknown }[] = [];

  const comments = new Map(
    issues.map((issue) => [
      issue.number,
      (issue.comments ?? []).map((comment, index) => ({
        ...comment,
        id: issue.number * 100 + index,
        updated_at: comment.created_at,
        user: { login: BOT },
      })),
    ])
  );

  const fetchImpl = vi.fn<typeof fetch>((input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const route = `${method} ${decodeURIComponent(url.pathname)}`;

    const body =
      init?.body === undefined ? undefined : JSON.parse(String(init.body));

    routes.push(route);

    if (method !== "GET") {
      writes.push({ body, route });
    }

    const respond = () => {
      if (route === `GET ${REPOSITORY}/issues`) {
        return Response.json(
          issues.map((issue) => ({
            number: issue.number,
            pull_request: issue.pullRequest ? {} : undefined,
          }))
        );
      }

      if (route === `GET ${REPOSITORY}/git/ref/tags/v1.2.0`) {
        return Response.json({ object: { sha: "tagged", type: "commit" } });
      }

      if (route === `GET ${REPOSITORY}/git/commits/tagged`) {
        return Response.json({
          committer: { date: TAGGED_AT },
          sha: "tagged",
        });
      }

      const { number, rest } =
        /^\w+ \/repos\/publira\/agents\/issues\/(?<number>\d+)\/(?<rest>.+)$/u.exec(
          route
        )?.groups ?? {};

      const issue = issues.find((each) => String(each.number) === number);
      const posted = comments.get(Number(number)) ?? [];

      if (issue === undefined) {
        return Response.json({ message: "Not Found" }, { status: 404 });
      }

      if (route.startsWith("GET") && rest === "events") {
        if (issue.eventsStatus !== undefined) {
          return Response.json(
            { message: "Forbidden" },
            { status: issue.eventsStatus }
          );
        }

        return Response.json(
          issue.labeledAt === undefined
            ? []
            : [
                {
                  created_at: issue.labeledAt,
                  event: "labeled",
                  label: { name: "waiting-for-release" },
                },
              ]
        );
      }

      if (route.startsWith("GET") && rest === "comments") {
        return Response.json(posted);
      }

      if (route.startsWith("POST") && rest === "comments") {
        const comment = {
          body: body.body,
          created_at: "2026-12-15T00:00:00Z",
          id: issue.number * 100 + 99,
          updated_at: "2026-12-15T00:00:00Z",
          user: { login: BOT },
        };

        posted.push(comment);
        comments.set(issue.number, posted);

        return Response.json(comment, { status: 201 });
      }

      if (
        route.startsWith("DELETE") &&
        rest === "labels/waiting-for-release" &&
        !issue.labelGone
      ) {
        return Response.json([]);
      }

      return Response.json({ message: "Not Found" }, { status: 404 });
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

const options = { author: BOT, owner: "publira", repo: "agents", release };

describe(clearWaitingForReleaseLabels, () => {
  it("clears an Issue labelled before the tagged commit, and comments", async () => {
    const github = fakeGitHub([{ labeledAt: BEFORE, number: 10 }]);

    await expect(
      clearWaitingForReleaseLabels({ ...options, octokit: github.octokit })
    ).resolves.toStrictEqual({
      issues: [
        {
          comment: { created: true, id: 1099 },
          issue: 10,
          labeledAt: "2026-12-13T00:00:00.000Z",
          status: "cleared",
        },
      ],
      taggedAt: "2026-12-14T09:30:00.000Z",
    });
    expect(github.writes).toStrictEqual([
      {
        body: { body: waitingForReleaseClearedComment(release) },
        route: `POST ${REPOSITORY}/issues/10/comments`,
      },
      {
        body: undefined,
        route: `DELETE ${REPOSITORY}/issues/10/labels/waiting-for-release`,
      },
    ]);
  });

  it("leaves an Issue labelled after the tagged commit", async () => {
    const github = fakeGitHub([{ labeledAt: AFTER, number: 11 }]);

    await expect(
      clearWaitingForReleaseLabels({ ...options, octokit: github.octokit })
    ).resolves.toMatchObject({
      issues: [
        {
          issue: 11,
          reason:
            "the label was applied after the tagged commit was made, so the release may not carry the prerequisite",
          status: "left",
        },
      ],
    });
    expect(github.writes).toStrictEqual([]);
  });

  it("does not comment again on a redelivery after the label stayed", async () => {
    const github = fakeGitHub([
      {
        comments: [
          {
            body: waitingForReleaseClearedComment(release),
            created_at: "2026-12-14T10:00:00Z",
          },
        ],
        labeledAt: BEFORE,
        number: 10,
      },
    ]);

    await expect(
      clearWaitingForReleaseLabels({ ...options, octokit: github.octokit })
    ).resolves.toMatchObject({
      issues: [{ comment: { created: false, id: 1000 }, status: "cleared" }],
    });
    expect(github.writes.map(({ route }) => route)).toStrictEqual([
      `DELETE ${REPOSITORY}/issues/10/labels/waiting-for-release`,
    ]);
  });

  it("comments again on an Issue labelled again since its last comment", async () => {
    const github = fakeGitHub([
      {
        comments: [
          {
            body: `${WAITING_FOR_RELEASE_CLEARED_MARKER}\nAn earlier release.`,
            created_at: "2026-12-01T00:00:00Z",
          },
        ],
        labeledAt: BEFORE,
        number: 10,
      },
    ]);

    await expect(
      clearWaitingForReleaseLabels({ ...options, octokit: github.octokit })
    ).resolves.toMatchObject({
      issues: [{ comment: { created: true }, status: "cleared" }],
    });
  });

  it("tells when the label was already gone", async () => {
    const github = fakeGitHub([
      { labelGone: true, labeledAt: BEFORE, number: 10 },
    ]);

    await expect(
      clearWaitingForReleaseLabels({ ...options, octokit: github.octokit })
    ).resolves.toMatchObject({
      issues: [{ reason: "the label is already gone", status: "left" }],
    });
  });

  it("only tells what it would do in a dry run", async () => {
    const github = fakeGitHub([{ labeledAt: BEFORE, number: 10 }]);

    await expect(
      clearWaitingForReleaseLabels({
        ...options,
        dryRun: true,
        octokit: github.octokit,
      })
    ).resolves.toMatchObject({
      issues: [{ issue: 10, status: "would-clear" }],
    });
    expect(github.writes).toStrictEqual([]);
  });

  it("goes on with the other Issues after one fails", async () => {
    const github = fakeGitHub([
      { eventsStatus: 403, labeledAt: BEFORE, number: 9 },
      { labeledAt: BEFORE, number: 10 },
    ]);

    await expect(
      clearWaitingForReleaseLabels({ ...options, octokit: github.octokit })
    ).resolves.toMatchObject({
      issues: [
        { error: expect.any(String), errorStatus: 403, status: "failed" },
        { issue: 10, status: "cleared" },
      ],
    });
  });

  it("skips pull requests, and the tag when no Issue waits", async () => {
    const github = fakeGitHub([
      { labeledAt: BEFORE, number: 12, pullRequest: true },
    ]);

    await expect(
      clearWaitingForReleaseLabels({ ...options, octokit: github.octokit })
    ).resolves.toStrictEqual({ issues: [] });
    expect(github.routes).toStrictEqual([`GET ${REPOSITORY}/issues`]);
  });
});

describe(summarizeWaitingForReleaseIssueResult, () => {
  it("names the comment of a cleared Issue", () => {
    expect(
      summarizeWaitingForReleaseIssueResult({
        comment: { created: true, id: 1099 },
        issue: 10,
        labeledAt: "2026-12-13T00:00:00.000Z",
        status: "cleared",
      })
    ).toStrictEqual({
      comment: 1099,
      commentCreated: true,
      error: undefined,
      errorStatus: undefined,
      issue: 10,
      labeledAt: "2026-12-13T00:00:00.000Z",
      modelInvoked: false,
      reason: undefined,
      status: "cleared",
    });
  });
});
