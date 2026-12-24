import { describe, expect, it } from "vitest";
import { z } from "zod";

import { createGitHubClient } from "./client.ts";
import { dynamic, fakeGitHub } from "./fake-github.ts";
import { listReviewThreads, resolveReviewThread } from "./review-thread.ts";

const location = { owner: "publira", pullNumber: 7, repo: "agents" };

interface CommentNode {
  author: { __typename: string; databaseId?: number; login: string } | null;
  url: string;
}

const graphqlRequest = z.object({
  query: z.string(),
  variables: z.looseObject({
    after: z.string().nullish(),
    id: z.string().optional(),
  }),
});

const comment = (n: number, login = "ykzts"): CommentNode => ({
  author: { __typename: "User", login },
  url: `https://github.com/publira/agents/pull/7#discussion_r${n}`,
});

/** Pull request 7's threads as GraphQL lists them, `perPage` at a time. */
const threadStore = (threads: CommentNode[][], perPage = 100) => {
  const page = <Node>(nodes: Node[], after: string | null | undefined) => {
    const start = Number(after ?? 0);
    const end = start + perPage;

    return {
      nodes: nodes.slice(start, end),
      pageInfo: { endCursor: String(end), hasNextPage: end < nodes.length },
    };
  };

  return fakeGitHub({
    "POST /graphql": dynamic(({ body }) => {
      const { variables } = graphqlRequest.parse(body);

      const data =
        variables.id === undefined
          ? {
              repository: {
                pullRequest: {
                  reviewThreads: page(
                    threads.map((comments, index) => ({
                      comments: page(comments, null),
                      id: `PRRT_${index}`,
                      isResolved: index === 1,
                    })),
                    variables.after
                  ),
                },
              },
            }
          : {
              node: {
                comments: page(
                  threads[Number(variables.id.replace("PRRT_", ""))] ?? [],
                  variables.after
                ),
              },
            };

      return Response.json({ data });
    }),
  });
};

describe(listReviewThreads, () => {
  it("lists the threads with who wrote their comments", async () => {
    const github = threadStore([
      [
        {
          ...comment(1),
          author: {
            __typename: "Bot",
            databaseId: 199_175_422,
            login: "chatgpt-codex-connector",
          },
        },
        comment(2),
      ],
      [{ ...comment(3), author: null }],
    ]);

    await expect(
      listReviewThreads(createGitHubClient({ fetch: github.fetch }), location)
    ).resolves.toStrictEqual([
      {
        comments: [
          {
            author: {
              id: 199_175_422,
              login: "chatgpt-codex-connector[bot]",
              type: "Bot",
            },
            url: comment(1).url,
          },
          {
            author: { id: undefined, login: "ykzts", type: "User" },
            url: comment(2).url,
          },
        ],
        id: "PRRT_0",
        isResolved: false,
      },
      {
        comments: [{ author: null, url: comment(3).url }],
        id: "PRRT_1",
        isResolved: true,
      },
    ]);
  });

  it("reads every page of the threads and of their comments", async () => {
    const github = threadStore(
      [
        [comment(1)],
        [comment(2), comment(3), comment(4), comment(5), comment(6)],
        [comment(7), comment(8), comment(9)],
      ],
      2
    );

    const threads = await listReviewThreads(
      createGitHubClient({ fetch: github.fetch }),
      location
    );

    expect(
      threads.map(({ comments, id }) => [id, comments.map(({ url }) => url)])
    ).toStrictEqual([
      ["PRRT_0", [1].map((n) => comment(n).url)],
      ["PRRT_1", [2, 3, 4, 5, 6].map((n) => comment(n).url)],
      ["PRRT_2", [7, 8, 9].map((n) => comment(n).url)],
    ]);
  });
});

describe(resolveReviewThread, () => {
  it("resolves the thread", async () => {
    const github = fakeGitHub({
      "POST /graphql": {
        data: { resolveReviewThread: { clientMutationId: null } },
      },
    });

    await resolveReviewThread(
      createGitHubClient({ fetch: github.fetch }),
      "PRRT_1"
    );

    expect(github.requests.map(({ body }) => body)).toStrictEqual([
      {
        query: expect.stringContaining("resolveReviewThread"),
        variables: { threadId: "PRRT_1" },
      },
    ]);
  });

  it("passes on GitHub's refusal", async () => {
    const github = fakeGitHub({
      "POST /graphql": {
        data: { resolveReviewThread: null },
        errors: [{ message: "Resource not accessible by integration" }],
      },
    });

    await expect(
      resolveReviewThread(createGitHubClient({ fetch: github.fetch }), "PRRT_1")
    ).rejects.toThrow("Resource not accessible by integration");
  });
});
