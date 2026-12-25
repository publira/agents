import { createGitHubClient } from "@publira/github";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { commentOnUnknownConfigFiles } from "./comment-on-unknown-config-files.ts";
import { readReviewedPullRequest } from "./read-reviewed-pull-request.ts";

const REPOSITORY = "/repos/publira/agents";
const BOT = "chachamaru-bot[bot]";
const location = { owner: "publira", pullNumber: 70, repo: "agents" };
const sentBody = z.object({ body: z.string() });

/** publira/agents#70 and the comments on it. */
const fakePullRequest = (files: string[]) => {
  const pull = { author: "ykzts", draft: false, unlisted: 0, files };

  const comments: {
    body: string;
    created_at: string;
    id: number;
    user: { login: string };
  }[] = [];

  const writes: string[] = [];

  const answer = (route: string, body?: string): Response => {
    switch (route) {
      case `GET ${REPOSITORY}/pulls/70`: {
        return Response.json({
          changed_files: pull.files.length + pull.unlisted,
          commits: 1,
          draft: pull.draft,
          head: { sha: "head" },
          labels: [],
          state: "open",
          title: "feat: x",
          user: { login: pull.author },
        });
      }

      case `GET ${REPOSITORY}/pulls/70/commits`: {
        return Response.json([{ commit: { message: "feat: x" }, sha: "head" }]);
      }

      case `GET ${REPOSITORY}/pulls/70/files`: {
        return Response.json(
          pull.files.map((filename) => ({ filename, status: "added" }))
        );
      }

      case `GET ${REPOSITORY}/issues/70/comments`: {
        return Response.json(comments);
      }

      case `POST ${REPOSITORY}/issues/70/comments`: {
        const comment = {
          body: sentBody.parse(JSON.parse(body ?? "")).body,
          created_at: "2026-12-25T00:00:00Z",
          id: comments.length + 1,
          user: { login: BOT },
        };

        comments.push(comment);

        return Response.json(comment);
      }

      case `PATCH ${REPOSITORY}/issues/comments/1`: {
        const [comment] = comments;

        if (comment !== undefined) {
          comment.body = sentBody.parse(JSON.parse(body ?? "")).body;
        }

        return Response.json(comment);
      }

      default: {
        return Response.json({ message: "Not Found" }, { status: 404 });
      }
    }
  };

  const octokit = createGitHubClient({
    fetch: vi.fn<typeof fetch>((input, init) => {
      const url = new URL(String(input));
      const route = `${init?.method ?? "GET"} ${url.pathname}`;

      if (!route.startsWith("GET")) {
        writes.push(route);
      }

      const response = answer(
        route,
        init?.body === undefined ? undefined : String(init.body)
      );

      Object.defineProperty(response, "url", { value: url.href });

      return Promise.resolve(response);
    }),
  });

  return {
    comments,
    pull,
    writes,
    async run({ dryRun = false } = {}) {
      return commentOnUnknownConfigFiles({
        ...location,
        botLogin: BOT,
        dryRun,
        octokit,
        pullRequest: await readReviewedPullRequest(octokit, location),
      });
    },
  };
};

describe(commentOnUnknownConfigFiles, () => {
  it("names the unknown files in one comment, and edits it when they change", async () => {
    const github = fakePullRequest([
      ".chachamaru/regenerate.yaml",
      "README.md",
    ]);

    await expect(github.run()).resolves.toStrictEqual({
      comment: { created: true, id: 1 },
      files: [".chachamaru/regenerate.yaml"],
      headSha: "head",
      status: "commented",
    });
    expect(github.comments[0]?.body).toContain(
      "```text\n.chachamaru/regenerate.yaml\n```"
    );
    await expect(github.run()).resolves.toMatchObject({ status: "left" });

    github.pull.files = [".chachamaru/sizes.yml"];

    await expect(github.run()).resolves.toMatchObject({
      comment: { id: 1 },
      status: "updated",
    });
    expect(github.comments[0]?.body).toContain(".chachamaru/sizes.yml");
  });

  it("says so in the comment once no unknown file is left", async () => {
    const github = fakePullRequest([".chachamaru/sizes.yml"]);
    await github.run();

    github.pull.files = [];

    await expect(github.run()).resolves.toMatchObject({ status: "updated" });
    expect(github.comments[0]?.body).toContain("no longer adds or changes");
    expect(github.comments).toHaveLength(1);
  });

  it("says nothing about the files the bot knows and those elsewhere", async () => {
    const github = fakePullRequest([".chachamarus/a.yml", "chachamaru/b.yml"]);

    await expect(github.run()).resolves.toMatchObject({
      files: [],
      status: "left",
    });
    expect(github.writes).toStrictEqual([]);
  });

  it("names a limited number of files", async () => {
    const github = fakePullRequest(
      Array.from({ length: 22 }, (_, index) => `.chachamaru/${index}.yml`)
    );

    await github.run();

    expect(github.comments[0]?.body).toContain(".chachamaru/19.yml");
    expect(github.comments[0]?.body).not.toContain(".chachamaru/20.yml");
    expect(github.comments[0]?.body).toContain("And 2 more.");
  });

  it("leaves the comment when GitHub does not list every file", async () => {
    const github = fakePullRequest([".chachamaru/sizes.yml"]);
    await github.run();

    github.pull.files = [];
    github.pull.unlisted = 3001;

    await expect(github.run()).resolves.toMatchObject({ status: "left" });
    expect(github.comments[0]?.body).toContain(".chachamaru/sizes.yml");
  });

  it("leaves a draft and a pull request the bot opened", async () => {
    const github = fakePullRequest([".chachamaru/sizes.yml"]);
    github.pull.draft = true;

    await expect(github.run()).resolves.toMatchObject({
      reason: "it is a draft",
      status: "left",
    });

    github.pull.draft = false;
    github.pull.author = BOT;

    await expect(github.run()).resolves.toMatchObject({
      reason: "the bot opened it",
      status: "left",
    });
    expect(github.writes).toStrictEqual([]);
  });

  it("only tells what it would do in a dry run", async () => {
    const github = fakePullRequest([".chachamaru/sizes.yml"]);

    await expect(github.run({ dryRun: true })).resolves.toMatchObject({
      status: "would-comment",
    });
    expect(github.writes).toStrictEqual([]);

    await github.run();
    github.pull.files = [];

    await expect(github.run({ dryRun: true })).resolves.toMatchObject({
      comment: { id: 1 },
      status: "would-update",
    });
    expect(github.writes).toHaveLength(1);
  });
});
