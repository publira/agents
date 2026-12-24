import type { Octokit } from "@octokit/rest";
import { z } from "zod";

import { restLogin } from "./actor.ts";
import type { PullRequestLocation } from "./pull-request-editor.ts";

export interface ReviewThreadComment {
  url: string;
  /**
   * Who posted it, or `null` once the account is deleted. The login is spelled
   * as the REST API does, `type` is such as `User` or `Bot`, and `id` is the
   * user ID of a bot, unset for others.
   */
  author: { login: string; type: string; id?: number } | null;
}

export interface ReviewThread {
  /** Its GraphQL node ID; the REST API knows no threads. */
  id: string;
  isResolved: boolean;
  /** Its comments, oldest first. The first one started the thread. */
  comments: ReviewThreadComment[];
}

const pageInfo = z.object({
  endCursor: z.string().nullable(),
  hasNextPage: z.boolean(),
});

const commentConnection = z.object({
  nodes: z.array(
    z
      .object({
        author: z
          .object({
            __typename: z.string(),
            databaseId: z.number().nullish(),
            login: z.string(),
          })
          .nullable(),
        url: z.string(),
      })
      .transform(({ author, url }): ReviewThreadComment => ({
        author:
          author === null
            ? null
            : {
                id: author.databaseId ?? undefined,
                login: restLogin(author),
                type: author.__typename,
              },
        url,
      }))
  ),
  pageInfo,
});

const threadsResponse = z.object({
  repository: z.object({
    pullRequest: z.object({
      reviewThreads: z.object({
        nodes: z.array(
          z.object({
            comments: commentConnection,
            id: z.string(),
            isResolved: z.boolean(),
          })
        ),
        pageInfo,
      }),
    }),
  }),
});

const threadCommentsResponse = z.object({
  node: z.object({ comments: commentConnection }),
});

const COMMENT_PAGE = `
  nodes {
    url
    author { __typename login ... on Bot { databaseId } }
  }
  pageInfo { hasNextPage endCursor }`;

const listLaterComments = async (
  octokit: Octokit,
  threadId: string,
  after: string | null
): Promise<ReviewThreadComment[]> => {
  const response = await octokit.graphql(
    `query ($id: ID!, $after: String) {
      node(id: $id) {
        ... on PullRequestReviewThread {
          comments(first: 100, after: $after) { ${COMMENT_PAGE} }
        }
      }
    }`,
    { id: threadId, after }
  );

  const { comments } = threadCommentsResponse.parse(response).node;

  return comments.pageInfo.hasNextPage
    ? [
        ...comments.nodes,
        ...(await listLaterComments(
          octokit,
          threadId,
          comments.pageInfo.endCursor
        )),
      ]
    : comments.nodes;
};

const listThreadsAfter = async (
  octokit: Octokit,
  location: PullRequestLocation,
  after: string | null
): Promise<ReviewThread[]> => {
  const { owner, repo, pullNumber } = location;

  const response = await octokit.graphql(
    `query ($owner: String!, $repo: String!, $number: Int!, $after: String) {
      repository(owner: $owner, name: $repo) {
        pullRequest(number: $number) {
          reviewThreads(first: 100, after: $after) {
            nodes {
              id
              isResolved
              comments(first: 100) { ${COMMENT_PAGE} }
            }
            pageInfo { hasNextPage endCursor }
          }
        }
      }
    }`,
    { number: pullNumber, after, owner, repo }
  );

  const { nodes, pageInfo: page } =
    threadsResponse.parse(response).repository.pullRequest.reviewThreads;

  const threads = await Promise.all(
    nodes.map(async ({ comments, id, isResolved }): Promise<ReviewThread> => ({
      comments: comments.pageInfo.hasNextPage
        ? [
            ...comments.nodes,
            ...(await listLaterComments(
              octokit,
              id,
              comments.pageInfo.endCursor
            )),
          ]
        : comments.nodes,
      id,
      isResolved,
    }))
  );

  return page.hasNextPage
    ? [
        ...threads,
        ...(await listThreadsAfter(octokit, location, page.endCursor)),
      ]
    : threads;
};

/**
 * Lists every review thread of a pull request, resolved or not, each with all
 * its comments. Only GraphQL tells threads apart and whether one is resolved.
 */
export const listReviewThreads = (
  octokit: Octokit,
  location: PullRequestLocation
): Promise<ReviewThread[]> => listThreadsAfter(octokit, location, null);

/**
 * Resolves a review thread. One that is resolved already stays so. GitHub does
 * not document which permission this needs from an App; it throws when GitHub
 * refuses it.
 */
export const resolveReviewThread = async (
  octokit: Octokit,
  threadId: string
): Promise<void> => {
  await octokit.graphql(
    `mutation ($threadId: ID!) {
      resolveReviewThread(input: { threadId: $threadId }) {
        clientMutationId
      }
    }`,
    { threadId }
  );
};
