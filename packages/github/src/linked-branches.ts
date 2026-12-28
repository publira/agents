import type { Octokit } from "@octokit/rest";
import { z } from "zod";

import type { RepositoryName } from "./repository-name.ts";

const pageInfo = z.object({
  endCursor: z.string().min(1).nullable(),
  hasNextPage: z.boolean(),
});

const connectionFields = {
  pageInfo,
  totalCount: z.int().nonnegative(),
};

const linkedBranches = z.object({
  ...connectionFields,
  nodes: z.array(
    z.object({
      id: z.string().min(1),
      ref: z.object({
        name: z.string().min(1),
        prefix: z.literal("refs/heads/"),
        repository: z.object({ id: z.string().min(1) }),
      }),
    })
  ),
});

const issuePages = z.object({
  repository: z.object({
    issues: z.object({
      ...connectionFields,
      nodes: z.array(z.object({ id: z.string().min(1), linkedBranches })),
    }),
  }),
});

const linkPages = z.object({ node: z.object({ linkedBranches }) });

const PAGE_FIELDS = "totalCount pageInfo { endCursor hasNextPage }";
const LINK_FIELDS = `${PAGE_FIELDS} nodes { id ref { name prefix repository { id } } }`;

interface Page {
  nodes: { id: string }[];
  pageInfo: z.infer<typeof pageInfo>;
  totalCount: number;
}

/** Reject moving counts, partial pages, and repeated nodes or cursors. */
const pageCursor = () => {
  const seenIds = new Set<string>();
  const seenCursors = new Set<string>();
  let total: number | undefined;

  return ({ nodes, pageInfo: info, totalCount }: Page): string | null => {
    total ??= totalCount;

    for (const { id } of nodes) {
      if (seenIds.has(id)) {
        throw new Error("Repeated node while listing issue branch links");
      }

      seenIds.add(id);
    }

    if (
      total !== totalCount ||
      (info.hasNextPage ? seenIds.size >= total : seenIds.size !== total)
    ) {
      throw new Error("Incomplete issue branch link pagination");
    }

    if (!info.hasNextPage) {
      return null;
    }

    if (
      nodes.length === 0 ||
      info.endCursor === null ||
      seenCursors.has(info.endCursor)
    ) {
      throw new Error("Missing next page of issue branch links");
    }

    seenCursors.add(info.endCursor);

    return info.endCursor;
  };
};

interface IssueLinkTarget {
  repositoryId: string;
  branch: string;
  signal: AbortSignal;
}

const issueHasLink = async (
  octokit: Octokit,
  {
    id,
    linkedBranches: firstPage,
  }: { id: string; linkedBranches: z.infer<typeof linkedBranches> },
  { repositoryId, branch, signal }: IssueLinkTarget
) => {
  const cursorFor = pageCursor();
  let page = firstPage;

  // Each page needs the cursor from the previous page.
  /* oxlint-disable no-await-in-loop */
  for (;;) {
    if (
      page.nodes.some(
        ({ ref }) => ref.repository.id === repositoryId && ref.name === branch
      )
    ) {
      return true;
    }

    const after = cursorFor(page);

    if (after === null) {
      return false;
    }

    const response = await octokit.graphql(
      `query ($id: ID!, $after: String!) {
        node(id: $id) {
          ... on Issue { linkedBranches(first: 100, after: $after) { ${LINK_FIELDS} } }
        }
      }`,
      { after, id, request: { signal } }
    );

    page = linkPages.parse(response).node.linkedBranches;
  }
  /* oxlint-enable no-await-in-loop */
};

/** GitHub exposes linked development branches on the issue, including closed issues. */
export const hasIssueBranchLink = async (
  octokit: Octokit,
  { owner, repo }: RepositoryName,
  target: IssueLinkTarget
): Promise<boolean> => {
  const cursorFor = pageCursor();
  let after: string | null = null;

  // Read the next page only after processing the links on this one.
  /* oxlint-disable no-await-in-loop */
  do {
    const response = await octokit.graphql(
      `query ($owner: String!, $repo: String!, $after: String) {
        repository(owner: $owner, name: $repo) {
          issues(first: 50, after: $after, orderBy: {field: CREATED_AT, direction: ASC}) {
            ${PAGE_FIELDS}
            nodes { id linkedBranches(first: 10) { ${LINK_FIELDS} } }
          }
        }
      }`,
      { after, owner, repo, request: { signal: target.signal } }
    );

    const { issues } = issuePages.parse(response).repository;

    for (const issue of issues.nodes) {
      if (await issueHasLink(octokit, issue, target)) {
        return true;
      }
    }

    after = cursorFor(issues);
  } while (after !== null);
  /* oxlint-enable no-await-in-loop */

  return false;
};
