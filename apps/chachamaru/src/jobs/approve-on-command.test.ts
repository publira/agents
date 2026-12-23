import { createGitHubClient } from "@publira/github";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  approvalCommandMarker,
  approveOnCommand,
  summarizeApproveOnCommandResult,
} from "./approve-on-command.ts";
import { AGENT_DISCLOSURES_MARKER } from "./review-agent-disclosures.ts";

const REPOSITORY = "/repos/publira/agents";
const PULL = `${REPOSITORY}/pulls/70`;
const BOT = "chachamaru-bot[bot]";
const HEAD = "4658aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const NEW_HEAD = "c0ffee0000000000000000000000000000000000";
const URL_OF_COMMENT = "https://github.com/publira/agents/pull/70#issuecomment";
const DISCLOSURE = "Assisted-by: Claude Code:claude-opus-5-5";

interface Review {
  id: number;
  body: string;
  commit_id: string;
  state: string;
  user: { login: string };
}

const request = z.object({
  body: z.string().optional(),
  commit_id: z.string().optional(),
  message: z.string().optional(),
});

const refuse = (status: number) =>
  Response.json({ message: "Refused" }, { status });

/** publira/agents#70 by ykzts and its reviews, kept as GitHub keeps them. */
const fakePullRequest = (initialReviews: Partial<Review>[] = []) => {
  const pull = {
    author: "ykzts",
    body: "Text.",
    draft: false,
    messages: ["feat: x"],
    pushedAt: "2026-12-23T06:00:00Z",
    repository: true,
    sha: HEAD,
    state: "open",
    // Commits GitHub counts but does not list.
    unlisted: 0,
  };

  /** What GitHub answers for ykzts's permission. */
  const access = { permission: "admin", status: 200 };
  /** What GitHub answers a dismissal with. */
  const dismissing = { status: 200 };

  const reviews: Review[] = initialReviews.map((review, index) => ({
    body: "",
    commit_id: HEAD,
    id: index + 1,
    state: "APPROVED",
    user: { login: BOT },
    ...review,
  }));

  const writes: string[] = [];
  const dismissals: (string | undefined)[] = [];
  /** Runs once, right after the first write of the given route. */
  const after = new Map<string, () => void>();

  const answerReview = (
    method: string,
    path: string,
    sent: z.infer<typeof request>
  ) => {
    const { id, action } =
      /\/reviews\/(?<id>\d+)(?:\/(?<action>\w+))?$/u.exec(path)?.groups ?? {};

    const review = reviews.find((entry) => entry.id === Number(id));

    if (review === undefined) {
      return refuse(404);
    }

    if (action === "dismissals" && dismissing.status !== 200) {
      return refuse(dismissing.status);
    }

    if (action === "dismissals") {
      review.state = "DISMISSED";
      dismissals.push(sent.message);
    } else if (review.state !== "PENDING") {
      return refuse(422);
    } else if (method === "DELETE") {
      reviews.splice(reviews.indexOf(review), 1);
    } else {
      review.state = "APPROVED";
    }

    return Response.json(review);
  };

  const answer = (
    method: string,
    path: string,
    sent: z.infer<typeof request>
  ): Response => {
    switch (`${method} ${path}`) {
      case `GET ${REPOSITORY}/collaborators/ykzts/permission`: {
        return Response.json(
          { permission: access.permission },
          { status: access.status }
        );
      }

      case `GET ${REPOSITORY}/activity`: {
        return Response.json([{ after: pull.sha, timestamp: pull.pushedAt }]);
      }

      case `GET ${PULL}`: {
        return Response.json({
          body: pull.body,
          commits: pull.messages.length + pull.unlisted,
          draft: pull.draft,
          head: {
            ref: "feat/x",
            repo: pull.repository
              ? { name: "agents", owner: { login: "publira" } }
              : null,
            sha: pull.sha,
          },
          labels: [],
          state: pull.state,
          user: { login: pull.author },
        });
      }

      case `GET ${PULL}/commits`: {
        return Response.json(
          pull.messages.map((message, index) => ({
            commit: { message },
            sha: index === pull.messages.length - 1 ? pull.sha : `c${index}`,
          }))
        );
      }

      case `GET ${PULL}/reviews`: {
        return Response.json(reviews);
      }

      case `POST ${PULL}/reviews`: {
        if (reviews.some(({ state }) => state === "PENDING")) {
          return refuse(422);
        }

        const created = {
          body: sent.body ?? "",
          commit_id: sent.commit_id ?? "",
          id: 100 + reviews.length,
          state: "PENDING",
          user: { login: BOT },
        };

        reviews.push(created);

        return Response.json(created);
      }

      default: {
        return answerReview(method, path, sent);
      }
    }
  };

  const fetchImpl = vi.fn<typeof fetch>((input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";

    const response = answer(
      method,
      url.pathname,
      request.parse(
        init?.body === undefined ? {} : JSON.parse(String(init.body))
      )
    );

    Object.defineProperty(response, "url", { value: url.href });

    if (method !== "GET") {
      const route = `${method} ${url.pathname.replace(PULL, "")}`;
      writes.push(route);
      after.get(route)?.();
      after.delete(route);
    }

    return Promise.resolve(response);
  });

  const octokit = createGitHubClient({
    fetch: fetchImpl,
    requestPolicy: { retries: 0 },
  });

  return {
    access,
    after,
    dismissing,
    dismissals,
    pull,
    reviews,
    writes,
    /** Handles a delivery of the comment, by default ykzts's command. */
    run: ({
      id = 50,
      body = "@chachamaru-bot approve",
      type = "User",
      dryRun = false,
    } = {}) =>
      approveOnCommand({
        botLogin: BOT,
        comment: {
          author: { login: "ykzts", type },
          createdAt: new Date("2026-12-23T06:10:00Z"),
          url: `${URL_OF_COMMENT}-${id}`,
          body,
          id,
        },
        owner: "publira",
        pendingReviewWait: 1,
        pullNumber: 70,
        repo: "agents",
        dryRun,
        octokit,
      }),
    states: () => reviews.map(({ state }) => state),
  };
};

const standingRequest = {
  body: AGENT_DISCLOSURES_MARKER,
  state: "CHANGES_REQUESTED",
};

const push = (github: ReturnType<typeof fakePullRequest>) => () => {
  github.pull.sha = NEW_HEAD;
  github.pull.pushedAt = "2026-12-23T06:10:05Z";
};

describe(approveOnCommand, () => {
  it("approves the head on a maintainer's command, the author's own too", async () => {
    const github = fakePullRequest();

    await expect(github.run()).resolves.toStrictEqual({
      headSha: HEAD,
      review: { created: true, id: 100 },
      status: "approved",
    });
    expect(github.reviews).toStrictEqual([
      {
        body: expect.stringContaining(approvalCommandMarker(50)),
        commit_id: HEAD,
        id: 100,
        state: "APPROVED",
        user: { login: BOT },
      },
    ]);
    expect(github.reviews[0]?.body).toContain(
      `Approved ${HEAD} as \`ykzts\`, who can write to this repository, asked in ${URL_OF_COMMENT}-50.`
    );
  });

  it("approves a pull request that discloses its agents", async () => {
    const github = fakePullRequest();
    github.pull.messages = [`feat: x\n\n${DISCLOSURE}`];
    github.pull.body = `Text.\n\n${DISCLOSURE}`;

    await expect(github.run()).resolves.toMatchObject({ status: "approved" });
  });

  it.each([
    ["a bot's comment", { type: "Bot" }, "the comment is not by a person"],
    [
      "a comment that mentions the command",
      { body: "Say `@chachamaru-bot approve`" },
      "the comment is not the command alone",
    ],
  ])("ignores %s", async (_label, comment, reason) => {
    const github = fakePullRequest();

    await expect(github.run(comment)).resolves.toStrictEqual({
      reason,
      status: "skipped",
    });
    expect(github.writes).toStrictEqual([]);
  });

  it.each([
    [{ permission: "read" }, "the author cannot write to the repository"],
    [{ permission: "none" }, "the author cannot write to the repository"],
    [
      { status: 404 },
      "the author's permission on the repository cannot be read",
    ],
    [
      { status: 403 },
      "the author's permission on the repository cannot be read",
    ],
  ])("refuses an author with the access %j", async (access, reason) => {
    const github = fakePullRequest();
    Object.assign(github.access, access);

    await expect(github.run()).resolves.toStrictEqual({
      reason,
      status: "skipped",
    });
    expect(github.writes).toStrictEqual([]);
  });

  it("writes nothing when looking up the permission fails", async () => {
    const github = fakePullRequest();
    github.access.status = 500;

    await expect(github.run()).rejects.toMatchObject({ status: 500 });
    expect(github.writes).toStrictEqual([]);
  });

  it.each([
    ["a draft", { draft: true }, "it is a draft"],
    ["a closed pull request", { state: "closed" }, "it is not open"],
    [
      "a pull request of its own",
      { author: BOT },
      "the bot opened it, and GitHub refuses an approval by the author",
    ],
    [
      "a pull request whose commits GitHub does not list in full",
      { unlisted: 250 },
      "GitHub lists only 1 of its 251 commits",
    ],
    [
      "a head pushed after the comment",
      { pushedAt: "2026-12-23T06:10:01Z" },
      "the head 4658aaa was pushed after the comment",
    ],
    [
      "a head pushed in the comment's second",
      { pushedAt: "2026-12-23T06:10:00Z" },
      "the head 4658aaa was pushed after the comment",
    ],
    [
      "a branch whose repository is deleted",
      { repository: false },
      "the repository of its branch is deleted",
    ],
    [
      "undisclosed agents",
      { messages: [`feat: x\n\n${DISCLOSURE}`] },
      "the Assisted-by trailers of its description differ from those of its commits",
    ],
  ])("refuses %s", async (_label, pull, reason) => {
    const github = fakePullRequest();
    Object.assign(github.pull, pull);

    await expect(github.run()).resolves.toStrictEqual({
      reason,
      headSha: HEAD,
      status: "skipped",
    });
    expect(github.writes).toStrictEqual([]);
  });

  it("refuses while its request for changes is outstanding", async () => {
    const github = fakePullRequest([standingRequest]);

    await expect(github.run()).resolves.toMatchObject({
      reason: "the bot's request for changes is outstanding",
      status: "skipped",
    });
    expect(github.states()).toStrictEqual(["CHANGES_REQUESTED"]);
  });

  it("approves the commit of a request for changes that was dismissed", async () => {
    const github = fakePullRequest([
      { ...standingRequest, state: "DISMISSED" },
    ]);

    await expect(github.run()).resolves.toMatchObject({ status: "approved" });
    expect(github.states()).toStrictEqual(["DISMISSED", "APPROVED"]);
  });

  it("approves again when a dismissed request for changes followed its approval", async () => {
    const github = fakePullRequest([
      { body: approvalCommandMarker(40) },
      { ...standingRequest, state: "DISMISSED" },
    ]);

    await expect(github.run()).resolves.toMatchObject({ status: "approved" });
  });

  it.each([
    ["on another command", approvalCommandMarker(40)],
    ["as an equivalent update", "Approved as the same update."],
  ])("leaves a head it already approved %s", async (_label, body) => {
    const github = fakePullRequest([{ body }]);

    await expect(github.run()).resolves.toStrictEqual({
      headSha: HEAD,
      reviewId: 1,
      status: "already-approved",
    });
    expect(github.writes).toStrictEqual([]);
  });

  it("changes nothing on a redelivery", async () => {
    const github = fakePullRequest();
    await github.run();
    const writes = [...github.writes];

    await expect(github.run()).resolves.toStrictEqual({
      headSha: HEAD,
      reviewId: 100,
      status: "already-handled",
    });
    expect(github.writes).toStrictEqual(writes);
  });

  it("submits one approval between concurrent deliveries", async () => {
    const github = fakePullRequest();
    const results = await Promise.all([github.run(), github.run()]);

    expect(github.states()).toStrictEqual(["APPROVED"]);
    expect(results.map(({ status }) => status)).toStrictEqual([
      "approved",
      "approved",
    ]);
  });

  it("does not bring back a dismissed approval, but takes a new command", async () => {
    const github = fakePullRequest([
      { body: approvalCommandMarker(50), state: "DISMISSED" },
    ]);

    await expect(github.run()).resolves.toMatchObject({
      reviewId: 1,
      status: "already-handled",
    });
    expect(github.writes).toStrictEqual([]);
    await expect(github.run({ id: 51 })).resolves.toMatchObject({
      status: "approved",
    });
  });

  it("leaves an outdated approval on a redelivery in a dry run", async () => {
    const github = fakePullRequest([{ body: approvalCommandMarker(50) }]);
    push(github)();

    await expect(github.run({ dryRun: true })).resolves.toMatchObject({
      status: "already-handled",
    });
    expect(github.writes).toStrictEqual([]);
  });

  it("takes back an outdated approval on a redelivery when it failed to before", async () => {
    const github = fakePullRequest();
    github.after.set("POST /reviews/100/events", push(github));
    github.dismissing.status = 500;

    await expect(github.run()).rejects.toMatchObject({ status: 500 });
    expect(github.states()).toStrictEqual(["APPROVED"]);

    github.dismissing.status = 200;

    await expect(github.run()).resolves.toStrictEqual({
      headSha: HEAD,
      reason: "the head moved to c0ffee0 meanwhile",
      review: { created: false, id: 100 },
      status: "withdrawn",
    });
    await expect(github.run()).resolves.toStrictEqual({
      headSha: NEW_HEAD,
      reviewId: 100,
      status: "already-handled",
    });
    expect(github.states()).toStrictEqual(["DISMISSED"]);
  });

  it.each([
    [
      "the head moves",
      (github: ReturnType<typeof fakePullRequest>) => push(github)(),
      "the head moved to c0ffee0 meanwhile",
    ],
    [
      "the disclosures stop matching",
      ({ pull }: ReturnType<typeof fakePullRequest>) => {
        pull.messages = [`feat: x\n\n${DISCLOSURE}`];
      },
      "the Assisted-by trailers of its description differ from those of its commits",
    ],
  ])(
    "submits nothing when %s before the submission, and takes the approval back after it",
    async (_label, change, reason) => {
      const before = fakePullRequest();
      before.after.set("POST /reviews", () => change(before));

      await expect(before.run()).resolves.toStrictEqual({
        reason,
        headSha: HEAD,
        status: "skipped",
      });
      expect(before.reviews).toStrictEqual([]);

      const later = fakePullRequest();
      later.after.set("POST /reviews/100/events", () => change(later));

      await expect(later.run()).resolves.toStrictEqual({
        reason,
        headSha: HEAD,
        review: { created: true, id: 100 },
        status: "withdrawn",
      });
      expect(later.states()).toStrictEqual(["DISMISSED"]);
      expect(later.dismissals).toStrictEqual([
        `Chachamaru takes back its approval of ${HEAD}: ${reason}.`,
      ]);
    }
  );

  it("keeps the approval of a pull request merged on it", async () => {
    const github = fakePullRequest();
    github.after.set("POST /reviews/100/events", () => {
      github.pull.state = "closed";
    });

    await expect(github.run()).resolves.toMatchObject({ status: "approved" });
  });

  it("leaves other reviewers' reviews as they are", async () => {
    const theirs = { state: "CHANGES_REQUESTED", user: { login: "yykamei" } };
    const github = fakePullRequest([theirs]);

    await expect(github.run()).resolves.toMatchObject({ status: "approved" });
    expect(github.reviews[0]).toMatchObject(theirs);
    expect(github.writes).toStrictEqual([
      "POST /reviews",
      "POST /reviews/101/events",
    ]);
  });

  it("writes nothing in a dry run", async () => {
    const github = fakePullRequest();

    await expect(github.run({ dryRun: true })).resolves.toStrictEqual({
      headSha: HEAD,
      status: "would-approve",
    });
    expect(github.writes).toStrictEqual([]);
  });
});

describe(summarizeApproveOnCommandResult, () => {
  it("names the head, the decision, and the review", () => {
    expect(
      summarizeApproveOnCommandResult({
        headSha: HEAD,
        reason: "the head moved to c0ffee0 meanwhile",
        review: { created: true, id: 100 },
        status: "withdrawn",
      })
    ).toStrictEqual({
      headSha: HEAD,
      modelInvoked: false,
      reason: "the head moved to c0ffee0 meanwhile",
      review: 100,
      reviewCreated: true,
      status: "withdrawn",
    });
    expect(
      summarizeApproveOnCommandResult({
        headSha: HEAD,
        reviewId: 1,
        status: "already-handled",
      })
    ).toMatchObject({ review: 1, reviewCreated: false });
  });
});
