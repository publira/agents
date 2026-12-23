import { createGitHubClient } from "@publira/github";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { readAgentAssistedPullRequest } from "./read-agent-assisted-pull-request.ts";
import {
  AGENT_DISCLOSURES_MARKER,
  reviewAgentDisclosures,
  summarizeReviewAgentDisclosuresResult,
} from "./review-agent-disclosures.ts";

const PULL = "/repos/publira/agents/pulls/70";
const BOT = "chachamaru-bot[bot]";
const CLAUDE = "Assisted-by: Claude Code:claude-opus-5-5";
const CODEX = "Assisted-by: Codex CLI:gpt-5";
const FIXED = `Text.\n\n${CLAUDE}`;

const location = { owner: "publira", pullNumber: 70, repo: "agents" };

interface Review {
  id: number;
  body: string;
  commit_id: string;
  state: string;
  user: { login: string };
}

const reviewRequest = z.object({
  body: z.string().optional(),
  commit_id: z.string().optional(),
  message: z.string().optional(),
  query: z.string().optional(),
  variables: z.object({ id: z.string().optional() }).optional(),
});

/** publira/agents#70 and its reviews, kept as GitHub keeps them. */
const fakePullRequest = () => {
  const pull = {
    author: "ykzts",
    body: "Text.",
    draft: false,
    // Commits GitHub counts but does not list.
    unlisted: 0,
    messages: [`feat: x\n\n${CLAUDE}`],
    sha: "head",
  };

  const reviews: Review[] = [];
  const writes: string[] = [];
  const dismissals: (string | undefined)[] = [];
  /** The IDs of the reviews hidden as resolved, in order. */
  const hidden: number[] = [];
  /** Runs once, right after the first write of the given route. */
  const after = new Map<string, () => void>();
  let dismissStatus = 200;
  let minimizeStatus = 200;

  const answerGraphql = ({
    query = "",
    variables,
  }: z.infer<typeof reviewRequest>): Response => {
    if (query.includes("minimizeComment")) {
      if (minimizeStatus !== 200) {
        return Response.json(
          { message: "Refused" },
          { status: minimizeStatus }
        );
      }

      if (query.includes("classifier: RESOLVED")) {
        hidden.push(Number(variables?.id));
      }

      return Response.json({
        data: { minimizeComment: { clientMutationId: null } },
      });
    }

    return Response.json({
      data: {
        repository: {
          pullRequest: {
            reviews: {
              nodes: reviews.map(({ body, id, state, user }) => ({
                author: {
                  __typename: user.login.endsWith("[bot]") ? "Bot" : "User",
                  login: user.login.replace("[bot]", ""),
                },
                fullDatabaseId: String(id),
                id: String(id),
                isMinimized: hidden.includes(id),
                body,
                state,
              })),
              pageInfo: { endCursor: null, hasNextPage: false },
            },
          },
        },
      },
    });
  };

  const answer = (
    method: string,
    path: string,
    request: z.infer<typeof reviewRequest>
  ): Response => {
    const { id, action } =
      /\/reviews\/(?<id>\d+)(?:\/(?<action>\w+))?$/u.exec(path)?.groups ?? {};

    const review = reviews.find((entry) => entry.id === Number(id));

    if (path === "/graphql") {
      return answerGraphql(request);
    }

    if (path === PULL) {
      return Response.json({
        body: pull.body,
        commits: pull.messages.length + pull.unlisted,
        draft: pull.draft,
        head: { sha: pull.sha },
        labels: [],
        state: "open",
        user: { login: pull.author },
      });
    }

    if (path === `${PULL}/commits`) {
      return Response.json(
        pull.messages.map((message, index) => ({
          commit: { message },
          sha: index === pull.messages.length - 1 ? pull.sha : `c${index}`,
        }))
      );
    }

    if (path === `${PULL}/reviews`) {
      if (method === "GET") {
        return Response.json(reviews);
      }

      if (reviews.some(({ state }) => state === "PENDING")) {
        return Response.json({ message: "One pending" }, { status: 422 });
      }

      const created = {
        body: request.body ?? "",
        commit_id: request.commit_id ?? "",
        id: reviews.length + 1,
        state: "PENDING",
        user: { login: BOT },
      };

      reviews.push(created);

      return Response.json(created);
    }

    if (review === undefined) {
      return Response.json({ message: "Not Found" }, { status: 404 });
    }

    if (action === "events") {
      if (review.state !== "PENDING") {
        return Response.json({ message: "Not pending" }, { status: 422 });
      }

      review.state = "CHANGES_REQUESTED";
    } else if (action === "dismissals") {
      if (dismissStatus !== 200) {
        return Response.json({ message: "Refused" }, { status: dismissStatus });
      }

      review.state = "DISMISSED";
      dismissals.push(request.message);
    } else if (method === "PUT") {
      review.body = request.body ?? "";
    }

    return Response.json(review);
  };

  const fetchImpl = vi.fn<typeof fetch>((input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";

    const request = reviewRequest.parse(
      init?.body === undefined ? {} : JSON.parse(String(init.body))
    );

    const response = answer(method, url.pathname, request);

    Object.defineProperty(response, "url", { value: url.href });

    const isQuery = request.query?.startsWith("query") ?? false;

    if (method !== "GET" && !isQuery) {
      const route = `${method} ${url.pathname.replace(PULL, "")}`;
      writes.push(route);
      after.get(route)?.();
      after.delete(route);
    }

    return Promise.resolve(response);
  });

  const octokit = createGitHubClient({ fetch: fetchImpl });

  return {
    after,
    dismissals,
    hidden,
    pull,
    reviews,
    writes,
    refuseDismissals: (status: number) => {
      dismissStatus = status;
    },
    refuseMinimizing: (status: number) => {
      minimizeStatus = status;
    },
    /** Handles a delivery: reads the pull request, then runs the job. */
    async run({ dryRun = false } = {}) {
      return reviewAgentDisclosures({
        ...location,
        dryRun,
        octokit,
        pullRequest: await readAgentAssistedPullRequest(octokit, location),
        reviewer: BOT,
      });
    },
    states: () => reviews.map(({ state }) => state),
  };
};

describe(reviewAgentDisclosures, () => {
  it("requests changes once on a mismatch that is delivered twice", async () => {
    const github = fakePullRequest();

    await expect(github.run()).resolves.toStrictEqual({
      commits: 1,
      headSha: "head",
      reason: "1 missing",
      reviews: [1],
      status: "requested",
    });
    await expect(github.run()).resolves.toMatchObject({
      reason: "changes are already requested",
      status: "left",
    });
    expect(github.states()).toStrictEqual(["CHANGES_REQUESTED"]);
  });

  it("dismisses on a fix and requests again on a regression, all on one head", async () => {
    const github = fakePullRequest();
    await github.run();

    github.pull.body = FIXED;

    await expect(github.run()).resolves.toMatchObject({
      reviews: [1],
      status: "dismissed",
    });
    expect(github.dismissals).toStrictEqual([
      "No change to the Assisted-by trailers is needed any more: the body ends with the disclosures of its commits.",
    ]);
    await expect(github.run()).resolves.toMatchObject({ status: "left" });

    github.pull.body = "Text.";

    await expect(github.run()).resolves.toMatchObject({
      reviews: [2],
      status: "requested",
    });
    expect(github.states()).toStrictEqual(["DISMISSED", "CHANGES_REQUESTED"]);
  });

  it("hides the dismissed request once, and it stays hidden on a regression", async () => {
    const github = fakePullRequest();
    await github.run();

    github.pull.body = FIXED;

    await expect(github.run()).resolves.toMatchObject({
      resolvedReviews: { minimized: 1 },
      status: "dismissed",
    });
    await expect(github.run()).resolves.toMatchObject({
      resolvedReviews: { minimized: 0 },
      status: "left",
    });

    github.pull.body = "Text.";
    await github.run();

    expect(github.states()).toStrictEqual(["DISMISSED", "CHANGES_REQUESTED"]);
    expect(github.hidden).toStrictEqual([1]);
  });

  it("leaves the review dismissed when it cannot hide it", async () => {
    const github = fakePullRequest();
    await github.run();

    github.pull.body = FIXED;
    github.refuseMinimizing(403);

    await expect(github.run()).resolves.toMatchObject({
      resolvedReviews: { error: expect.any(String), status: 403 },
      reviews: [1],
      status: "dismissed",
    });
    expect(github.states()).toStrictEqual(["DISMISSED"]);
    expect(github.hidden).toStrictEqual([]);
  });

  it("hides at a later evaluation, but not in a dry run, what it could not hide", async () => {
    const github = fakePullRequest();
    await github.run();
    github.pull.body = FIXED;
    github.refuseMinimizing(403);
    await github.run();

    github.refuseMinimizing(200);

    await expect(github.run({ dryRun: true })).resolves.not.toHaveProperty(
      "resolvedReviews"
    );
    expect(github.hidden).toStrictEqual([]);

    await expect(github.run()).resolves.toMatchObject({
      resolvedReviews: { minimized: 1 },
      status: "left",
    });
    expect(github.hidden).toStrictEqual([1]);
  });

  it("hides the dismissed review when the body regresses right after the dismissal", async () => {
    const github = fakePullRequest();
    await github.run();

    github.pull.body = FIXED;
    github.after.set("PUT /reviews/1/dismissals", () => {
      github.pull.body = "Text.";
    });

    await expect(github.run()).resolves.toMatchObject({
      resolvedReviews: { minimized: 1 },
      reviews: [2],
      status: "requested",
    });
    expect(github.states()).toStrictEqual(["DISMISSED", "CHANGES_REQUESTED"]);
    expect(github.hidden).toStrictEqual([1]);
  });

  it("hides the review a concurrent delivery dismissed first", async () => {
    const github = fakePullRequest();
    await github.run();
    github.pull.body = FIXED;

    await Promise.all([github.run(), github.run()]);

    expect(github.states()).toStrictEqual(["DISMISSED"]);
    expect(new Set(github.hidden)).toStrictEqual(new Set([1]));
  });

  it("shows every disclosure once, in a block to copy", async () => {
    const github = fakePullRequest();
    github.pull.body = FIXED;
    github.pull.messages = [CLAUDE, CLAUDE, CODEX].map(
      (trailer) => `feat: x\n\n${trailer}`
    );

    await github.run();

    const body = github.reviews[0]?.body ?? "";

    expect(body.startsWith(AGENT_DISCLOSURES_MARKER)).toBeTruthy();
    expect(body).toContain(`does not:\n\n\`\`\`text\n${CODEX}\n\`\`\``);
    expect(body).toContain(`\`\`\`text\n${CLAUDE}\n${CODEX}\n\`\`\``);
  });

  it("names the command that trims the description only while that would correct it", async () => {
    const github = fakePullRequest();
    const guidance = "```text\n@chachamaru-bot trim-after-trailers\n```";
    await github.run();
    const [review] = github.reviews;

    expect(review?.body).not.toContain("trim-after-trailers");

    github.pull.body = `${FIXED}\n\nA footer.`;

    await expect(github.run()).resolves.toMatchObject({ status: "updated" });
    expect(github.reviews[0]?.body).toContain(guidance);

    github.pull.body = `${FIXED}\n\n${FIXED}\n\nA footer.`;

    await expect(github.run()).resolves.toMatchObject({ status: "updated" });
    expect(github.reviews[0]?.body).not.toContain("trim-after-trailers");
  });

  it("fences a value that holds backticks", async () => {
    const github = fakePullRequest();
    github.pull.messages = ["feat: x\n\nAssisted-by: ```@ykzts"];

    await github.run();

    expect(github.reviews[0]?.body).toContain(
      "````text\nAssisted-by: ```@ykzts\n````"
    );
  });

  it("updates the standing request when a later commit adds an agent", async () => {
    const github = fakePullRequest();
    await github.run();

    github.pull.messages.push(`fix: y\n\n${CODEX}`);
    github.pull.sha = "new-head";

    await expect(github.run()).resolves.toMatchObject({
      reviews: [1],
      status: "updated",
    });
    expect(github.states()).toStrictEqual(["CHANGES_REQUESTED"]);
    expect(github.reviews[0]?.body).toContain(CODEX);
  });

  it("clears the request once a force-push removes the last assisted commit", async () => {
    const github = fakePullRequest();
    await github.run();

    github.pull.messages = ["feat: x"];
    github.pull.sha = "new-head";

    await expect(github.run()).resolves.toMatchObject({
      reason: "no commit discloses an agent",
      resolvedReviews: { minimized: 1 },
      status: "dismissed",
    });
    expect(github.hidden).toStrictEqual([1]);
  });

  it("changes nothing when GitHub does not list every commit", async () => {
    const github = fakePullRequest();
    await github.run();
    const before = github.writes.length;

    github.pull.body = FIXED;
    github.pull.unlisted = 250;

    await expect(github.run()).resolves.toMatchObject({
      reason: "GitHub lists only 1 of its 251 commits",
      status: "left",
    });
    expect(github.writes).toHaveLength(before);
  });

  it("leaves the bot's other reviews and other people's alone", async () => {
    const github = fakePullRequest();

    const others = [
      { body: "Another check.", login: BOT, state: "CHANGES_REQUESTED" },
      { body: "Same update.", login: BOT, state: "APPROVED" },
      {
        body: AGENT_DISCLOSURES_MARKER,
        login: "ykzts",
        state: "CHANGES_REQUESTED",
      },
      { body: "Another check.", login: BOT, state: "DISMISSED" },
      { body: AGENT_DISCLOSURES_MARKER, login: "ykzts", state: "DISMISSED" },
    ].map(({ body, login, state }, index) => ({
      body,
      state,
      commit_id: "head",
      id: index + 1,
      user: { login },
    }));

    github.reviews.push(...structuredClone(others));

    await expect(github.run()).resolves.toMatchObject({ reviews: [6] });

    github.pull.body = FIXED;

    await expect(github.run()).resolves.toMatchObject({
      reviews: [6],
      status: "dismissed",
    });

    expect(github.reviews.slice(0, 5)).toStrictEqual(others);
    expect(github.hidden).toStrictEqual([6]);
  });

  it("submits one request between concurrent deliveries", async () => {
    const github = fakePullRequest();

    await Promise.all([github.run(), github.run()]);

    expect(github.states()).toStrictEqual(["CHANGES_REQUESTED"]);
  });

  it("takes back a request when the body was fixed while it submitted it", async () => {
    const github = fakePullRequest();
    github.after.set("POST /reviews/1/events", () => {
      github.pull.body = FIXED;
    });

    await expect(github.run()).resolves.toMatchObject({ status: "dismissed" });
    expect(github.states()).toStrictEqual(["DISMISSED"]);
  });

  it("leaves a pull request the bot opened, which it cannot review", async () => {
    const github = fakePullRequest();
    github.pull.author = BOT;

    await expect(github.run()).resolves.toMatchObject({
      reason: "the bot opened it",
      status: "left",
    });
    expect(github.writes).toStrictEqual([]);
  });

  it("leaves a draft", async () => {
    const github = fakePullRequest();
    github.pull.draft = true;

    await expect(github.run()).resolves.toMatchObject({ status: "left" });
    expect(github.writes).toStrictEqual([]);
  });

  it("only tells what it would do in a dry run", async () => {
    const github = fakePullRequest();

    await expect(github.run({ dryRun: true })).resolves.toMatchObject({
      reviews: [],
      status: "would-request",
    });
    expect(github.writes).toStrictEqual([]);

    await github.run();
    const before = github.writes.length;

    github.pull.messages.push(`fix: y\n\n${CODEX}`);

    await expect(github.run({ dryRun: true })).resolves.toMatchObject({
      reviews: [1],
      status: "would-update",
    });

    github.pull.messages.pop();
    github.pull.body = FIXED;

    await expect(github.run({ dryRun: true })).resolves.toMatchObject({
      reviews: [1],
      status: "would-dismiss",
    });
    expect(github.writes).toHaveLength(before);
  });

  it("fails when GitHub refuses the dismissal", async () => {
    const github = fakePullRequest();
    await github.run();
    github.pull.body = FIXED;
    github.refuseDismissals(403);

    await expect(github.run()).rejects.toMatchObject({ status: 403 });
    expect(github.states()).toStrictEqual(["CHANGES_REQUESTED"]);
    expect(github.hidden).toStrictEqual([]);
  });
});

describe(summarizeReviewAgentDisclosuresResult, () => {
  it("logs the decision without a model", () => {
    expect(
      summarizeReviewAgentDisclosuresResult({
        commits: 1,
        headSha: "head",
        reason: "1 missing",
        reviews: [1],
        status: "requested",
      })
    ).toStrictEqual({
      commits: 1,
      headSha: "head",
      minimizeError: undefined,
      minimizeErrorStatus: undefined,
      minimizedReviews: undefined,
      modelInvoked: false,
      reason: "1 missing",
      reviews: ["1"],
      status: "requested",
    });
  });

  it.each([
    [{ minimized: 2 }, { minimizedReviews: 2 }],
    [
      { error: "Forbidden", status: 403 },
      { minimizeError: "Forbidden", minimizeErrorStatus: 403 },
    ],
  ])(
    "logs what became of the dismissed reviews: %o",
    (resolvedReviews, fields) => {
      expect(
        summarizeReviewAgentDisclosuresResult({
          commits: 1,
          headSha: "head",
          reason: "no commit discloses an agent",
          status: "left",
          resolvedReviews,
        })
      ).toMatchObject(fields);
    }
  );
});
