import { createGitHubClient } from "@publira/github";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  commentOnRegenerationFailure,
  resolveRegenerationFailure,
  summarizeRegenerationComment,
} from "./comment-on-regeneration-failure.ts";
import type { RegenerationTargetResult } from "./regenerate-generated-output.ts";

const REPOSITORY = "/repos/publira/agents";
const BOT = "chachamaru-bot[bot]";
const MARKER = "<!-- chachamaru:regeneration-failure -->";
const location = { owner: "publira", pullNumber: 31, repo: "agents" };
const sentBody = z.object({ body: z.string() });

const graphqlRequest = z.object({
  query: z.string(),
  variables: z.record(z.string(), z.unknown()),
});

const failed = (output: string, target = "codegen") => ({
  exitCode: 1,
  status: "failed" as const,
  step: "setup" as const,
  output,
  target,
});

const unchanged = {
  ignoredPaths: [],
  status: "unchanged" as const,
  target: "codegen",
};

/** publira/agents#31 and the comments on it. */
const fakePullRequest = () => {
  const pull = { head: "head", state: "open" };
  const comments: { body: string; id: number; isMinimized: boolean }[] = [];
  const writes: string[] = [];

  const answerGraphql = (request: string) => {
    const { query, variables } = graphqlRequest.parse(JSON.parse(request));

    if (!query.includes("mutation")) {
      return {
        repository: {
          issueOrPullRequest: {
            comments: {
              nodes: comments.map(({ body, id, isMinimized }) => ({
                author: { __typename: "Bot", login: "chachamaru-bot" },
                fullDatabaseId: String(id),
                id: `IC_${id}`,
                body,
                isMinimized,
              })),
              pageInfo: { endCursor: null, hasNextPage: false },
            },
          },
        },
      };
    }

    const minimizes = !query.includes("unminimizeComment");
    writes.push(minimizes ? "minimize" : "unminimize");

    for (const comment of comments) {
      if (`IC_${comment.id}` === variables.id) {
        comment.isMinimized = minimizes;
      }
    }

    return {};
  };

  const answer = (route: string, request: string): Response => {
    switch (route) {
      case `GET ${REPOSITORY}/pulls/31`: {
        return Response.json({ head: { sha: pull.head }, state: pull.state });
      }

      case `GET ${REPOSITORY}/issues/31/comments`: {
        return Response.json(
          comments.map(({ body, id }) => ({
            created_at: "2026-12-27T00:00:00Z",
            user: { login: BOT },
            body,
            id,
          }))
        );
      }

      case `POST ${REPOSITORY}/issues/31/comments`: {
        const comment = {
          ...sentBody.parse(JSON.parse(request)),
          id: comments.length + 1,
          isMinimized: false,
        };

        writes.push("create");
        comments.push(comment);

        return Response.json(comment);
      }

      case `PATCH ${REPOSITORY}/issues/comments/1`: {
        const [comment] = comments;
        writes.push("update");

        if (comment !== undefined) {
          comment.body = sentBody.parse(JSON.parse(request)).body;
        }

        return Response.json(comment);
      }

      case "POST /graphql": {
        return Response.json({ data: answerGraphql(request) });
      }

      default: {
        return Response.json({ message: "Not Found" }, { status: 404 });
      }
    }
  };

  const octokit = createGitHubClient({
    fetch: vi.fn<typeof fetch>((input, init) => {
      const url = new URL(String(input));

      const response = answer(
        `${init?.method ?? "GET"} ${url.pathname}`,
        String(init?.body)
      );

      Object.defineProperty(response, "url", { value: url.href });

      return Promise.resolve(response);
    }),
  });

  const options = { ...location, botLogin: BOT, octokit };

  return {
    comments,
    pull,
    writes,
    resolve: (headSha = "head", dryRun = false) =>
      resolveRegenerationFailure({ ...options, dryRun, headSha }),
    run: (
      targets: RegenerationTargetResult[],
      { dryRun = false, headSha = "head" } = {}
    ) =>
      commentOnRegenerationFailure({
        ...options,
        dryRun,
        result: { status: "evaluated", headSha, targets },
      }),
  };
};

describe(commentOnRegenerationFailure, () => {
  it("names the target, the step, the exit code, and the output of a failure", async () => {
    const { comments, run } = fakePullRequest();

    await expect(
      run([{ ...failed("npm ERR! 404\n"), exitCode: 127 }])
    ).resolves.toStrictEqual({
      comment: { created: true, id: 1 },
      status: "commented",
    });

    const body = comments[0]?.body ?? "";

    expect(body.startsWith(MARKER)).toBeTruthy();
    expect(body).toContain("on head,");
    expect(body).toContain(
      "**Target `codegen`**: a `setup` command failed with exit code 127. The end of the output:\n\n```text\nnpm ERR! 404\n```"
    );
  });

  it("says when a command ran out of time without output", async () => {
    const { comments, run } = fakePullRequest();

    await run([{ ...failed(""), exitCode: 124, step: "command" }]);

    expect(comments[0]?.body).toContain(
      "its `command` failed with exit code 124 (it ran out of time) and no output."
    );
  });

  it("names every failed target, without quoting an error of the bot", async () => {
    const { comments, run } = fakePullRequest();

    await run([
      failed("not found"),
      { ...unchanged, target: "docs" },
      { error: "secret detail", status: "error", target: "ios-packages" },
    ]);

    const body = comments[0]?.body ?? "";

    expect(body).toContain("**Target `codegen`**");
    expect(body).toContain(
      "**Target `ios-packages`**: the regeneration stopped"
    );
    expect(body).not.toContain("`docs`");
    expect(body).not.toContain("secret detail");
  });

  it("keeps an output of backticks in its block, and the comment within GitHub's limit", async () => {
    const { comments, run } = fakePullRequest();

    await run(
      Array.from({ length: 40 }, (_, index) =>
        failed("`".repeat(2000), `target-${index}`)
      )
    );

    expect(comments[0]?.body.length).toBeLessThan(65_536);
    expect(comments[0]?.body).toContain(
      `${"`".repeat(501)}text\n${"`".repeat(500)}\n${"`".repeat(501)}`
    );
  });

  it("updates the one comment when a later head fails again", async () => {
    const { comments, pull, run, writes } = fakePullRequest();

    await run([failed("first")]);
    pull.head = "later";

    await expect(
      run([failed("second")], { headSha: "later" })
    ).resolves.toStrictEqual({ comment: { id: 1 }, status: "updated" });
    expect(comments).toHaveLength(1);
    expect(comments[0]?.body).toContain("second");
    expect(comments[0]?.body).toContain("on later,");
    expect(writes).toStrictEqual(["create", "update"]);
  });

  it("writes nothing when the same head fails the same way", async () => {
    const { run, writes } = fakePullRequest();

    // GitHub does not keep a carriage return on its own.
    await run([failed("10%\r100%\r\nfailed\r\n")]);

    await expect(
      run([failed("10%\r100%\r\nfailed\r\n")])
    ).resolves.toMatchObject({
      reason: "the comment already says so",
      status: "left",
    });
    expect(writes).toStrictEqual(["create"]);
  });

  it("minimizes the comment once a regeneration succeeds, and shows it again for a later failure", async () => {
    const { comments, run, writes } = fakePullRequest();

    await run([failed("first")]);

    await expect(run([unchanged])).resolves.toStrictEqual({
      comment: { id: 1 },
      status: "resolved",
    });
    expect(comments).toMatchObject([{ isMinimized: true }]);

    await expect(run([failed("first")])).resolves.toStrictEqual({
      comment: { id: 1 },
      status: "updated",
    });
    expect(comments).toMatchObject([{ isMinimized: false }]);
    expect(writes).toStrictEqual(["create", "minimize", "unminimize"]);
  });

  it("minimizes the comment on the head its commit moved the pull request to", async () => {
    const { pull, run, writes } = fakePullRequest();

    await run([failed("first")]);
    pull.head = "regenerated";

    await expect(
      run([
        {
          commitSha: "regenerated",
          ignoredPaths: [],
          paths: ["gen/api.txt"],
          status: "committed",
          target: "codegen",
        },
      ])
    ).resolves.toMatchObject({ status: "resolved" });
    expect(writes).toStrictEqual(["create", "minimize"]);
  });

  it("writes nothing for a success without an earlier failure", async () => {
    const { run, writes } = fakePullRequest();

    await expect(run([unchanged])).resolves.toMatchObject({ status: "left" });
    expect(writes).toStrictEqual([]);
  });

  it.each<RegenerationTargetResult>([
    {
      ignoredPaths: [],
      paths: ["gen/api.txt"],
      status: "head-moved",
      target: "codegen",
    },
    { reason: "the head has no ci.yml", status: "skipped", target: "codegen" },
  ])("keeps the comment for a target that is $status", async (target) => {
    const { run, writes } = fakePullRequest();

    await run([failed("first")]);

    await expect(run([target])).resolves.toMatchObject({ status: "left" });
    expect(writes).toStrictEqual(["create"]);
  });

  it.each([
    ["moved", { head: "later" }, "the head moved"],
    ["closed", { state: "closed" }, "the pull request is closed"],
  ])("leaves a pull request that %s meanwhile", async (_label, now, reason) => {
    const { pull, run, writes } = fakePullRequest();
    Object.assign(pull, now);

    await expect(run([failed("first")])).resolves.toStrictEqual({
      status: "left",
      reason,
    });
    expect(writes).toStrictEqual([]);
  });

  it("logs what it would post in a dry run", async () => {
    const { run, writes } = fakePullRequest();

    const result = await run([failed("first")], { dryRun: true });

    expect(summarizeRegenerationComment(result)).toMatchObject({
      body: expect.stringContaining("first"),
      status: "would-comment",
    });
    expect(writes).toStrictEqual([]);

    await run([failed("first")]);

    await expect(
      run([failed("second")], { dryRun: true })
    ).resolves.toMatchObject({
      body: expect.stringContaining("second"),
      comment: { id: 1 },
      status: "would-update",
    });
    await expect(run([unchanged], { dryRun: true })).resolves.toStrictEqual({
      comment: { id: 1 },
      status: "would-resolve",
    });
    expect(writes).toStrictEqual(["create"]);
  });
});

describe(resolveRegenerationFailure, () => {
  it("minimizes the comment once", async () => {
    const { resolve, run, writes } = fakePullRequest();

    await run([failed("first")]);

    await expect(resolve()).resolves.toMatchObject({ status: "resolved" });
    await expect(resolve()).resolves.toMatchObject({ status: "left" });
    expect(writes).toStrictEqual(["create", "minimize"]);
  });

  it("leaves the comment when the head moved", async () => {
    const { resolve, run, writes } = fakePullRequest();

    await run([failed("first")]);

    await expect(resolve("earlier")).resolves.toStrictEqual({
      reason: "the head moved",
      status: "left",
    });
    expect(writes).toStrictEqual(["create"]);
  });
});
