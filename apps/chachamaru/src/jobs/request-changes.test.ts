import { createGitHubClient } from "@publira/github";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { CHANGE_REQUEST_MARKER } from "./change-request-grounds.ts";
import { readReviewedPullRequest } from "./read-reviewed-pull-request.ts";
import {
  requestChanges,
  summarizeRequestChangesResult,
} from "./request-changes.ts";

const REPOSITORY = "/repos/publira/agents";
const PULL = `${REPOSITORY}/pulls/70`;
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

interface FakeRepository {
  manifest: { devDependencies: Record<string, string> };
  settings: Record<string, boolean | string>;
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
    // Changed files GitHub counts but does not list.
    unlistedFiles: 0,
    // Commits GitHub counts but does not list.
    unlisted: 0,
    messages: [`feat: x\n\n${CLAUDE}`],
    sha: "head",
    title: "feat: x",
  };

  /** How the repository squashes, and its default branch's package.json. */
  const repository: FakeRepository = {
    manifest: { devDependencies: { "@publira/commitlint-config": "0.1.1" } },
    settings: {
      allow_squash_merge: true,
      squash_merge_commit_message: "PR_BODY",
      squash_merge_commit_title: "PR_TITLE",
    },
  };

  /** The source of each file it changes, by path; `null` once deleted. */
  const files = new Map<string, string | null>();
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

  /**
   * The repository's settings and manifest, the files the pull request
   * changes, or what one of them holds.
   */
  const answerFiles = (path: string): Response | undefined => {
    if (path === REPOSITORY) {
      return Response.json(repository.settings);
    }

    if (path === `${REPOSITORY}/contents/package.json`) {
      return Response.json({
        content: Buffer.from(JSON.stringify(repository.manifest)).toString(
          "base64"
        ),
        encoding: "base64",
        type: "file",
      });
    }

    if (path === `${PULL}/files`) {
      return Response.json(
        [...files].map(([filename, source]) => ({
          filename,
          status: source === null ? "removed" : "modified",
        }))
      );
    }

    const source =
      files.get(
        decodeURIComponent(path).replace(`${REPOSITORY}/contents/`, "")
      ) ?? undefined;

    return source === undefined
      ? undefined
      : Response.json({
          content: Buffer.from(source).toString("base64"),
          encoding: "base64",
          size: source.length,
          type: "file",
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
        changed_files: files.size + pull.unlistedFiles,
        commits: pull.messages.length + pull.unlisted,
        draft: pull.draft,
        head: { sha: pull.sha },
        labels: [],
        state: "open",
        title: pull.title,
        user: { login: pull.author },
      });
    }

    const fileResponse = answerFiles(path);

    if (fileResponse !== undefined) {
      return fileResponse;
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
    files,
    hidden,
    pull,
    repository,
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
      return requestChanges({
        ...location,
        dryRun,
        octokit,
        pullRequest: await readReviewedPullRequest(octokit, location),
        reviewer: BOT,
      });
    },
    states: () => reviews.map(({ state }) => state),
  };
};

describe(requestChanges, () => {
  it("requests changes once on a mismatch that is delivered twice", async () => {
    const github = fakePullRequest();

    await expect(github.run()).resolves.toStrictEqual({
      commits: 1,
      files: [],
      headSha: "head",
      reason: "Assisted-by trailers: 1 missing",
      reviews: [1],
      rules: [],
      status: "requested",
    });
    await expect(github.run()).resolves.toMatchObject({
      reason: "changes are already requested: Assisted-by trailers: 1 missing",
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
      "No change is needed any more: the body ends with the disclosures of its commits; it changes no file under .chachamaru/ that the bot reads; its squash commit would pass commitlint.",
    ]);
    await expect(github.run()).resolves.toMatchObject({ status: "left" });

    github.pull.body = "Text.";

    await expect(github.run()).resolves.toMatchObject({
      reviews: [2],
      status: "requested",
    });
    expect(github.states()).toStrictEqual(["DISMISSED", "CHANGES_REQUESTED"]);
  });

  it("asks for no disclosure on a Renovate pull request", async () => {
    const github = fakePullRequest();
    github.pull.author = "renovate[bot]";

    await expect(github.run()).resolves.toMatchObject({ status: "left" });
    expect(github.writes).toStrictEqual([]);
  });

  it("dismisses a request that stands for the disclosures on a Renovate pull request", async () => {
    const github = fakePullRequest();
    await github.run();

    github.pull.author = "renovate[bot]";

    await expect(github.run()).resolves.toMatchObject({
      resolvedReviews: { minimized: 1 },
      reviews: [1],
      status: "dismissed",
    });
    expect(github.dismissals).toStrictEqual([
      expect.stringContaining("Renovate rewrites its description"),
    ]);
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

    expect(body.startsWith(CHANGE_REQUEST_MARKER)).toBeTruthy();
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
      reason:
        "no commit discloses an agent; it changes no file under .chachamaru/ that the bot reads; its squash commit would pass commitlint",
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
        body: CHANGE_REQUEST_MARKER,
        login: "ykzts",
        state: "CHANGES_REQUESTED",
      },
      { body: "Another check.", login: BOT, state: "DISMISSED" },
      { body: CHANGE_REQUEST_MARKER, login: "ykzts", state: "DISMISSED" },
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

const REGENERATE = ".chachamaru/regenerate.yml";
const REVIEW_SIZE = ".chachamaru/review-size.yml";
const VALID = "triggers: [a]\npaths: [b]\ncommand: c\n";
const INVALID = "triggers: [a]\npaths: [b]\n";

/**
 * A pull request without a disclosure that leaves the regeneration file
 * invalid.
 */
const fakeConfigChange = (path = REGENERATE, source = INVALID) => {
  const github = fakePullRequest();
  github.pull.messages = ["feat: x"];
  github.files.set(path, source);

  return github;
};

describe("requestChanges for the files that configure the bot", () => {
  it("requests changes with the parser's reason", async () => {
    const github = fakeConfigChange();
    github.files.set("src/index.ts", "");

    await expect(github.run()).resolves.toMatchObject({
      files: [REGENERATE],
      reason: expect.stringMatching(
        /^\.chachamaru\/regenerate\.yml: .*command/u
      ),
      reviews: [1],
      status: "requested",
    });

    const body = github.reviews[0]?.body ?? "";

    expect(body.startsWith(CHANGE_REQUEST_MARKER)).toBeTruthy();
    expect(body).toMatch(/```text\n\.chachamaru\/regenerate\.yml: .*command/u);
    expect(body).toContain(
      "https://chachamaru.publira.dev/schemas/regenerate/v1.json"
    );
    expect(body).not.toContain("Assisted-by");
  });

  it("dismisses the request once a push makes the file valid", async () => {
    const github = fakeConfigChange();
    await github.run();

    github.files.set(REGENERATE, VALID);
    github.pull.sha = "new-head";

    await expect(github.run()).resolves.toMatchObject({
      resolvedReviews: { minimized: 1 },
      reviews: [1],
      status: "dismissed",
    });
    expect(github.states()).toStrictEqual(["DISMISSED"]);
  });

  it("updates the request when the reason changes, and names every invalid file", async () => {
    const github = fakeConfigChange();
    await github.run();

    github.files.set(REVIEW_SIZE, "weights: 1");

    await expect(github.run()).resolves.toMatchObject({
      reviews: [1],
      status: "updated",
    });
    expect(github.reviews[0]?.body).toContain(`\`${REGENERATE}\``);
    expect(github.reviews[0]?.body).toContain(`\`${REVIEW_SIZE}\``);
    await expect(github.run()).resolves.toMatchObject({ status: "left" });
  });

  it.each([
    ["deletes the file", [[REGENERATE, null] as const]],
    ["no longer changes it", []],
  ])("dismisses once the pull request %s", async (_label, files) => {
    const github = fakeConfigChange();
    await github.run();

    github.files.clear();

    for (const [path, source] of files) {
      github.files.set(path, source);
    }

    await expect(github.run()).resolves.toMatchObject({ status: "dismissed" });
  });

  it("keeps one request for both grounds until neither is left", async () => {
    const github = fakeConfigChange();
    github.pull.messages = [`feat: x\n\n${CLAUDE}`];

    const steps = [
      ["Text.", INVALID],
      [FIXED, INVALID],
      ["Text.", VALID],
      [FIXED, VALID],
    ] as const;

    const seen: unknown[] = [];

    for (const [body, source] of steps) {
      github.pull.body = body;
      github.files.set(REGENERATE, source);
      // oxlint-disable-next-line no-await-in-loop -- one delivery after another
      const { status } = await github.run();
      const text = github.reviews[0]?.body ?? "";

      seen.push([
        status,
        text.includes(CLAUDE),
        text.includes(REGENERATE),
        github.states(),
      ]);
    }

    expect(seen).toStrictEqual([
      ["requested", true, true, ["CHANGES_REQUESTED"]],
      ["updated", false, true, ["CHANGES_REQUESTED"]],
      ["updated", true, false, ["CHANGES_REQUESTED"]],
      ["dismissed", true, false, ["DISMISSED"]],
    ]);
  });

  it("keeps only the files in the request on a Renovate pull request", async () => {
    const github = fakeConfigChange();
    github.pull.messages = [`feat: x\n\n${CLAUDE}`];
    await github.run();

    expect(github.reviews[0]?.body).toContain(CLAUDE);

    github.pull.author = "renovate[bot]";

    await expect(github.run()).resolves.toMatchObject({
      reviews: [1],
      status: "updated",
    });
    expect(github.reviews[0]?.body).not.toContain(CLAUDE);
    expect(github.reviews[0]?.body).toContain(REGENERATE);
    expect(github.states()).toStrictEqual(["CHANGES_REQUESTED"]);
  });

  it("keeps the disclosures it cannot judge in the request", async () => {
    const github = fakeConfigChange();
    github.pull.messages = [`feat: x\n\n${CLAUDE}`];
    await github.run();

    github.pull.unlisted = 250;
    github.files.set(REGENERATE, VALID);

    await expect(github.run()).resolves.toMatchObject({ status: "updated" });
    expect(github.states()).toStrictEqual(["CHANGES_REQUESTED"]);
    expect(github.reviews[0]?.body).toContain(CLAUDE);
    expect(github.reviews[0]?.body).not.toContain(REGENERATE);
  });

  it("keeps the files it cannot judge in the request", async () => {
    const github = fakeConfigChange();
    await github.run();

    github.files.clear();
    github.pull.unlistedFiles = 3001;

    await expect(github.run()).resolves.toMatchObject({
      reason: "GitHub lists only 0 of its 3001 changed files",
      status: "left",
    });
    expect(github.states()).toStrictEqual(["CHANGES_REQUESTED"]);
  });

  it("changes a request that still stands from before the files were a ground", async () => {
    const github = fakeConfigChange();
    github.pull.unlisted = 250;
    github.reviews.push({
      body: `${CHANGE_REQUEST_MARKER}\n\nThe trailers differ.`,
      commit_id: "head",
      id: 1,
      state: "CHANGES_REQUESTED",
      user: { login: BOT },
    });

    await expect(github.run()).resolves.toMatchObject({
      reviews: [1],
      status: "updated",
    });
    expect(github.reviews[0]?.body).toContain("The trailers differ.");
    expect(github.reviews[0]?.body).toContain(REGENERATE);
  });

  it("shows what the file holds in a code block only", async () => {
    const github = fakeConfigChange(REVIEW_SIZE, 'weights: []\n"```@ykzts": 1');

    await github.run();

    expect(github.reviews[0]?.body).toMatch(/````text\n.*```@ykzts.*\n````/u);
  });

  it("leaves a draft and a pull request the bot opened", async () => {
    const github = fakeConfigChange();
    github.pull.draft = true;

    await expect(github.run()).resolves.toMatchObject({
      reason: "it is a draft",
      status: "left",
    });

    github.pull.draft = false;
    github.pull.author = BOT;

    await expect(github.run()).resolves.toMatchObject({ status: "left" });
    expect(github.writes).toStrictEqual([]);
  });
});

const BAD_TITLE = "Add a check";

/** A pull request whose only fault is its title. */
const fakeBadTitle = (title = BAD_TITLE) => {
  const github = fakePullRequest();
  github.pull.title = title;
  github.pull.body = FIXED;

  return github;
};

describe("requestChanges for the squash commit's message", () => {
  it.each([
    [BAD_TITLE, ["subject-empty", "type-empty"]],
    // 95 characters, and 101 with the number.
    [`feat: ${"x".repeat(89)}`, ["header-max-length"]],
    ["feat: 確認を追加", ["publira/header-cjk"]],
  ])("requests changes for the title %s", async (title, rules) => {
    const github = fakeBadTitle(title);

    await expect(github.run()).resolves.toStrictEqual({
      commits: 1,
      files: [],
      headSha: "head",
      reason: `squash commit: ${rules.join(", ")}`,
      reviews: [1],
      status: "requested",
      rules,
    });

    const body = github.reviews[0]?.body ?? "";

    expect(body.startsWith(CHANGE_REQUEST_MARKER)).toBeTruthy();
    expect(body).toContain(`\`\`\`text\n${title} (#70)\n\`\`\``);
    expect(body).not.toContain("`Assisted-by`");
    expect(
      Array.from(body.matchAll(/ \[(?<rule>[\w/-]+)\]$/gmu), ([, rule]) => rule)
    ).toStrictEqual(rules);
  });

  it("requests changes for the description", async () => {
    const github = fakeBadTitle("feat: x");
    github.pull.messages = ["feat: x"];
    github.pull.body = "Text.\n\nAssisted-by: Claude Code:";

    await expect(github.run()).resolves.toMatchObject({
      rules: ["publira/assisted-by-format"],
      status: "requested",
    });
  });

  it("dismisses the request once the title passes, on the same head", async () => {
    const github = fakeBadTitle();
    await github.run();

    github.pull.title = "feat: add a check";

    await expect(github.run()).resolves.toMatchObject({
      resolvedReviews: { minimized: 1 },
      reviews: [1],
      rules: [],
      status: "dismissed",
    });
    expect(github.states()).toStrictEqual(["DISMISSED"]);
    expect(github.hidden).toStrictEqual([1]);
  });

  it("shares one request with the other grounds until none is left", async () => {
    const github = fakeBadTitle();
    github.pull.body = "Text.";
    github.files.set(REGENERATE, INVALID);

    const corrections = [
      () => {
        // The first delivery corrects nothing.
      },
      () => {
        github.pull.body = FIXED;
      },
      () => {
        github.files.set(REGENERATE, VALID);
      },
      () => {
        github.pull.title = "feat: x";
      },
    ];

    const seen: unknown[] = [];

    for (const correct of corrections) {
      correct();
      // oxlint-disable-next-line no-await-in-loop -- one delivery after another
      const { status } = await github.run();
      const text = github.reviews[0]?.body ?? "";

      seen.push([
        status,
        text.includes(CLAUDE),
        text.includes("[type-empty]"),
        text.includes(REGENERATE),
      ]);
    }

    expect(seen).toStrictEqual([
      ["requested", true, true, true],
      ["updated", false, true, true],
      ["updated", false, true, false],
      ["dismissed", false, true, false],
    ]);
    expect(github.states()).toStrictEqual(["DISMISSED"]);
  });

  it("keeps in the request each ground it cannot judge now", async () => {
    const github = fakeBadTitle();
    github.pull.body = "Text.";
    github.files.set(REGENERATE, INVALID);
    await github.run();

    github.pull.unlisted = 250;
    github.repository.settings = {};
    github.files.set(REGENERATE, VALID);

    await expect(github.run()).resolves.toMatchObject({ status: "updated" });
    expect(github.states()).toStrictEqual(["CHANGES_REQUESTED"]);

    const body = github.reviews[0]?.body ?? "";

    expect(
      [CLAUDE, "[type-empty]", REGENERATE].map((text) => body.includes(text))
    ).toStrictEqual([true, true, false]);
    await expect(github.run()).resolves.toMatchObject({ status: "left" });
  });

  it.each([
    [
      "lacks the preset",
      ({ repository }: ReturnType<typeof fakePullRequest>) => {
        repository.manifest.devDependencies = {};
      },
    ],
    [
      "squashes with the commits' messages",
      ({ repository }: ReturnType<typeof fakePullRequest>) => {
        repository.settings.squash_merge_commit_message = "COMMIT_MESSAGES";
      },
    ],
    [
      "does not show its settings",
      ({ repository }: ReturnType<typeof fakePullRequest>) => {
        repository.settings = {};
      },
    ],
  ])("leaves a repository alone that %s", async (_label, change) => {
    const github = fakeBadTitle();
    change(github);

    await expect(github.run()).resolves.toMatchObject({
      rules: [],
      status: "left",
    });
    expect(github.reviews).toStrictEqual([]);
  });

  it("leaves Renovate's title and a draft's alone", async () => {
    const github = fakeBadTitle();
    github.pull.author = "renovate[bot]";

    await expect(github.run()).resolves.toMatchObject({ status: "left" });

    github.pull.author = "ykzts";
    github.pull.draft = true;

    await expect(github.run()).resolves.toMatchObject({ status: "left" });
    expect(github.writes).toStrictEqual([]);
  });

  it("logs nothing the author wrote", async () => {
    const github = fakeBadTitle("Secret 名前");

    const logged = JSON.stringify(
      summarizeRequestChangesResult(await github.run())
    );

    expect(logged).toContain("publira/header-cjk");
    expect(logged).not.toMatch(/Secret|名前/u);
  });
});

describe(summarizeRequestChangesResult, () => {
  it("logs the decision without a model", () => {
    expect(
      summarizeRequestChangesResult({
        commits: 1,
        files: [".chachamaru/regenerate.yml"],
        headSha: "head",
        reason: "1 missing",
        reviews: [1],
        rules: ["type-empty"],
        status: "requested",
      })
    ).toStrictEqual({
      commits: 1,
      files: [".chachamaru/regenerate.yml"],
      headSha: "head",
      minimizeError: undefined,
      minimizeErrorStatus: undefined,
      minimizedReviews: undefined,
      modelInvoked: false,
      reason: "1 missing",
      reviews: ["1"],
      rules: ["type-empty"],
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
        summarizeRequestChangesResult({
          commits: 1,
          files: [],
          headSha: "head",
          reason: "no commit discloses an agent",
          rules: [],
          status: "left",
          resolvedReviews,
        })
      ).toMatchObject(fields);
    }
  );
});
