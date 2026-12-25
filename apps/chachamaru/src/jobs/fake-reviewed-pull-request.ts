// A stand-in for the GitHub API in the tests of the jobs that approve a pull
// request on somebody else's word, or that a comment gives a command to.
import { createGitHubClient } from "@publira/github";
import { vi } from "vitest";
import { z } from "zod";

const REPOSITORY = "/repos/publira/agents";
const PULL = `${REPOSITORY}/pulls/70`;
const REACTIONS = `${REPOSITORY}/issues/comments/50/reactions`;

// The comments of the pull request, or one of them, but not its reactions.
const COMMENTS =
  /^\/repos\/publira\/agents\/issues\/(?:70\/comments|comments\/\d+)$/u;

export const BOT = "chachamaru-bot[bot]";
export const HEAD = "4658aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
export const NEW_HEAD = "c0ffee0000000000000000000000000000000000";

export interface FakeReview {
  id: number;
  body: string;
  commit_id: string;
  state: string;
  user: { login: string };
}

export interface FakeComment {
  author: { __typename: string; databaseId?: number; login: string } | null;
  body: string;
  editor: { __typename: string; login: string } | null;
  fullDatabaseId: string;
  lastEditedAt: string | null;
  url: string;
}

/** A comment that the bot posted, as the REST API returns it. */
export interface PostedComment {
  body: string;
  created_at: string;
  id: number;
  user: { login: string };
}

export interface FakeThread {
  /** Who wrote each of its comments, oldest first. */
  authors: FakeComment["author"][];
  id: string;
  isResolved: boolean;
}

export interface DismissedEvent {
  actor: { login: string } | null;
  dismissed_review: { review_id: number };
  event: "review_dismissed";
}

/** The event of a review's dismissal, by an account deleted since if `null`. */
export const dismissedEvent = (
  reviewId: number,
  login: string | null
): DismissedEvent => ({
  actor: login === null ? null : { login },
  dismissed_review: { review_id: reviewId },
  event: "review_dismissed",
});

const request = z.object({
  body: z.string().optional(),
  content: z.string().optional(),
  commit_id: z.string().optional(),
  event: z.string().optional(),
  message: z.string().optional(),
  query: z.string().optional(),
  variables: z
    .object({ id: z.string().optional(), threadId: z.string().optional() })
    .optional(),
});

const refuse = (status: number) =>
  Response.json({ message: "Refused" }, { status });

/** A page of a GraphQL connection, the only one. */
const page = (nodes: unknown[]) => ({
  nodes,
  pageInfo: { endCursor: null, hasNextPage: false },
});

/**
 * What GitHub answers about the repository itself, which adopted the
 * commitlint preset and squashes with a pull request's title and body.
 */
const answerRepository = (path: string): Response | undefined => {
  if (path === REPOSITORY) {
    return Response.json({
      allow_squash_merge: true,
      squash_merge_commit_message: "PR_BODY",
      squash_merge_commit_title: "PR_TITLE",
    });
  }

  return path === `${REPOSITORY}/contents/package.json`
    ? Response.json({
        content: Buffer.from(
          '{"devDependencies":{"@publira/commitlint-config":"0.1.1"}}'
        ).toString("base64"),
        encoding: "base64",
        type: "file",
      })
    : undefined;
};

interface FakePull {
  author: string;
  body: string;
  draft: boolean;
  /** When the body was last edited. */
  editedAt: string | null;
  /** The source of each file it adds, by path. */
  files: Record<string, string>;
  /** The names of its labels. */
  labels: string[];
  messages: string[];
  pushedAt: string;
  /** Whether the repository of its branch still exists. */
  repository: boolean;
  sha: string;
  state: string;
  title: string;
  /** Commits GitHub counts but does not list. */
  unlisted: number;
}

/**
 * publira/agents#70 by ykzts, its reviews, and its comments, kept as GitHub
 * keeps them.
 */
export const fakeReviewedPullRequest = (
  initialReviews: Partial<FakeReview>[] = []
) => {
  const pull: FakePull = {
    author: "ykzts",
    body: "Text.",
    draft: false,
    editedAt: null,
    files: {},
    labels: [],
    messages: ["feat: x"],
    pushedAt: "2026-12-23T06:00:00Z",
    repository: true,
    sha: HEAD,
    state: "open",
    title: "feat: x",
    unlisted: 0,
  };

  /** What GitHub answers for ykzts's permission. */
  const access = { permission: "admin", status: 200 };
  /** What GitHub answers for the permission of anyone else, by login. */
  const permissions = new Map<string, string>();
  /** What GitHub answers a dismissal with. */
  const dismissing = { status: 200 };
  /** What GitHub answers a request to minimize a review with. */
  const minimizing = { status: 200 };
  /** What GitHub answers a reaction to the comment 50 with. */
  const reacting = { status: 200 };
  /** The bot's reactions to the comment 50, of which GitHub keeps one a kind. */
  const reactions = new Set<string>();

  const reviews: FakeReview[] = initialReviews.map((review, index) => ({
    body: "",
    commit_id: HEAD,
    id: index + 1,
    state: "APPROVED",
    user: { login: BOT },
    ...review,
  }));

  /** The comments on the pull request, as GraphQL returns them. */
  const comments: FakeComment[] = [];
  /** The review threads, as GraphQL returns them. */
  const threads: FakeThread[] = [];
  /** The IDs of the threads that GitHub refuses to resolve. */
  const unresolvable = new Set<string>();
  /** The dismissals among the pull request's events. */
  const events: DismissedEvent[] = [];

  /** The files of the default branch, by path. */
  const defaultBranch: Record<string, string> = {};
  /** The comments posted on the pull request through the REST API. */
  const posted: PostedComment[] = [];

  /** The IDs of the reviews that are minimized. */
  const minimized: string[] = [];
  const writes: string[] = [];
  const dismissals: (string | undefined)[] = [];
  /** Runs once, right after the first REST request of the given route. */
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
      events.push(dismissedEvent(review.id, BOT));
    } else if (review.state !== "PENDING") {
      return refuse(422);
    } else if (method === "DELETE") {
      reviews.splice(reviews.indexOf(review), 1);
    } else {
      review.state =
        sent.event === "REQUEST_CHANGES" ? "CHANGES_REQUESTED" : "APPROVED";
    }

    return Response.json(review);
  };

  const answerReaction = ({ content = "" }: z.infer<typeof request>) => {
    if (reacting.status !== 200) {
      return refuse(reacting.status);
    }

    const status = reactions.has(content) ? 200 : 201;
    reactions.add(content);

    return Response.json({ content, id: 7 }, { status });
  };

  const answerGraphql = ({
    query = "",
    variables,
  }: z.infer<typeof request>): Response => {
    if (query.includes("minimizeComment") && minimizing.status !== 200) {
      return refuse(minimizing.status);
    }

    if (query.includes("minimizeComment")) {
      minimized.push(variables?.id ?? "");

      return Response.json({
        data: { minimizeComment: { clientMutationId: null } },
      });
    }

    if (query.includes("resolveReviewThread")) {
      const thread = threads.find(({ id }) => id === variables?.threadId);

      if (thread === undefined || unresolvable.has(thread.id)) {
        return Response.json({
          data: { resolveReviewThread: null },
          errors: [{ message: "Resource not accessible by integration" }],
        });
      }

      thread.isResolved = true;

      return Response.json({
        data: { resolveReviewThread: { clientMutationId: null } },
      });
    }

    return Response.json({
      data: {
        repository: {
          autoMergeAllowed: true,
          mergeCommitAllowed: false,
          rebaseMergeAllowed: false,
          squashMergeAllowed: true,
          issueOrPullRequest: { comments: page(comments) },
          pullRequest: {
            autoMergeRequest: null,
            baseRefName: "main",
            headRefOid: pull.sha,
            id: "PR_70",
            mergeQueueEntry: null,
            mergeStateStatus: "CLEAN",
            state: pull.state.toUpperCase(),
            lastEditedAt: pull.editedAt,
            reviewThreads: page(
              threads.map(({ authors, id, isResolved }) => ({
                comments: page(
                  authors.map((author) => ({ url: `${PULL}#${id}`, author }))
                ),
                id,
                isResolved,
              }))
            ),
            reviews: page(
              reviews.map(({ body, id, state, user }) => ({
                author: {
                  __typename: user.login.endsWith("[bot]") ? "Bot" : "User",
                  login: user.login.replace("[bot]", ""),
                },
                fullDatabaseId: String(id),
                id: String(id),
                isMinimized: minimized.includes(String(id)),
                body,
                state,
              }))
            ),
          },
        },
      },
    });
  };

  /** The files it adds, or what one of them holds. */
  const answerFiles = ({ pathname: path, searchParams }: URL): Response => {
    if (path === `${PULL}/files`) {
      return Response.json(
        Object.entries(pull.files).map(([filename, content]) => ({
          filename,
          additions: content.split("\n").length,
          deletions: 0,
          status: "added",
        }))
      );
    }

    const content = (searchParams.has("ref") ? pull.files : defaultBranch)[
      decodeURIComponent(path).replace(`${REPOSITORY}/contents/`, "")
    ];

    return content === undefined
      ? refuse(404)
      : Response.json({
          content: Buffer.from(content).toString("base64"),
          encoding: "base64",
          size: content.length,
          type: "file",
        });
  };

  /** Lists, posts, or updates the comments of the pull request. */
  const answerComments = (
    method: string,
    path: string,
    sent: z.infer<typeof request>
  ): Response => {
    if (method === "GET") {
      return Response.json(posted);
    }

    if (method === "POST") {
      const comment = {
        body: sent.body ?? "",
        created_at: "2026-12-23T06:20:00Z",
        id: 200 + posted.length,
        user: { login: BOT },
      };

      posted.push(comment);

      return Response.json(comment, { status: 201 });
    }

    const comment = posted.find(({ id }) => path.endsWith(`/${id}`));

    if (comment === undefined) {
      return refuse(404);
    }

    comment.body = sent.body ?? "";

    return Response.json(comment);
  };

  /** The pull request as the REST API returns it. */
  const describePull = () => ({
    body: pull.body,
    changed_files: Object.keys(pull.files).length,
    commits: pull.messages.length + pull.unlisted,
    base: {
      ref: "main",
      repo: {
        full_name: "publira/agents",
        owner: { login: "publira", type: "Organization" },
      },
      sha: "base",
    },
    draft: pull.draft,
    head: {
      ref: "feat/x",
      repo: pull.repository
        ? {
            full_name: "publira/agents",
            name: "agents",
            owner: { login: "publira" },
          }
        : null,
      sha: pull.sha,
    },
    labels: pull.labels.map((name) => ({ name })),
    locked: false,
    mergeable: true,
    state: pull.state,
    title: pull.title,
    user: {
      login: pull.author,
      type: pull.author.endsWith("[bot]") ? "Bot" : "User",
    },
  });

  const answer = (
    method: string,
    path: string,
    sent: z.infer<typeof request>
  ): Response => {
    const permission = permissions.get(
      /\/collaborators\/(?<login>[^/]+)\/permission$/u.exec(path)?.groups
        ?.login ?? ""
    );

    if (permission !== undefined) {
      return Response.json({ permission });
    }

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
        return Response.json(describePull());
      }

      case `PATCH ${PULL}`: {
        pull.body = sent.body ?? pull.body;
        // After every comment the tests give a command in.
        pull.editedAt = "2026-12-23T06:30:00Z";

        return Response.json({});
      }

      case `GET ${PULL}/commits`: {
        return Response.json(
          pull.messages.map((message, index) => ({
            commit: { message },
            sha: index === pull.messages.length - 1 ? pull.sha : `c${index}`,
          }))
        );
      }

      case `GET ${REPOSITORY}/issues/70/events`: {
        return Response.json([
          { actor: { login: "ykzts" }, event: "labeled" },
          ...events,
        ]);
      }

      // The label of a small change.
      case `GET ${REPOSITORY}/labels/size%2Fxs`: {
        return Response.json({ archived_at: null });
      }

      case `POST ${REACTIONS}`: {
        return answerReaction(sent);
      }

      case "POST /graphql": {
        return answerGraphql(sent);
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

    const readsFiles =
      url.pathname === `${PULL}/files` ||
      url.pathname.startsWith(`${REPOSITORY}/contents/`);

    const response =
      answerRepository(url.pathname) ??
      (readsFiles
        ? answerFiles(url)
        : (COMMENTS.test(url.pathname) ? answerComments : answer)(
            method,
            url.pathname,
            request.parse(
              init?.body === undefined ? {} : JSON.parse(String(init.body))
            )
          ));

    Object.defineProperty(response, "url", { value: url.href });

    if (url.pathname !== "/graphql") {
      const route = `${method} ${url.pathname.replace(PULL, "")}`;

      if (method !== "GET") {
        writes.push(route);
      }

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
    comments,
    defaultBranch,
    dismissing,
    dismissals,
    events,
    minimized,
    minimizing,
    octokit,
    permissions,
    posted,
    pull,
    reacting,
    reactions,
    reviews,
    threads,
    unresolvable,
    writes,
    states: () => reviews.map(({ state }) => state),
  };
};
