import type { Octokit } from "@octokit/rest";
import { z } from "zod";

import { isSameRepository, unlessGone } from "./issue-metadata.ts";
import { issueLocationOf } from "./issue.ts";
import type { IssueLocation } from "./issue.ts";
import type { RepositoryName } from "./repository-name.ts";

/** An issue with what shows who works on it. */
export interface IssueClaim extends IssueLocation {
  /** `open` or `closed`. */
  state: string;
  /** The name of its status, unset where a repository has none. */
  status?: string;
  /** The logins of its assignees. */
  assignees: string[];
  /** How many sub-issues it has, in any repository. */
  subIssues: number;
  updatedAt: Date;
}

/** An entry of an issue's timeline. */
export interface IssueTimelineEntry {
  /** What happened, as the REST API names it, such as `assigned`. */
  event: string;
  at: Date;
  /** When it was last edited, for a comment. */
  updatedAt?: Date;
  /** The comment, when the entry is one. */
  comment?: { id: number; author?: string; body: string };
  /** When the pull request that refers to the issue was last updated. */
  pullRequestUpdatedAt?: Date;
}

// Octokit's types do not carry issue statuses yet, which are in public
// preview.
const issueResponse = z.object({
  assignees: z.array(z.object({ login: z.string() })).nullish(),
  number: z.number(),
  pull_request: z.looseObject({}).optional(),
  repository_url: z.string(),
  state: z.string(),
  status: z.object({ name: z.string() }).nullish(),
  sub_issues_summary: z.object({ total: z.number() }).nullish(),
  updated_at: z.string(),
});

const claimOf = (issue: z.infer<typeof issueResponse>): IssueClaim => ({
  ...issueLocationOf(issue),
  assignees: (issue.assignees ?? []).map(({ login }) => login),
  state: issue.state,
  status: issue.status?.name,
  subIssues: issue.sub_issues_summary?.total ?? 0,
  updatedAt: new Date(issue.updated_at),
});

/**
 * Lists a repository's open issues that have an assignee, without its pull
 * requests.
 */
export const listAssignedIssues = async (
  octokit: Octokit,
  { owner, repo }: RepositoryName
): Promise<IssueClaim[]> => {
  const listed = await unlessGone(() =>
    octokit.paginate(octokit.rest.issues.listForRepo, {
      assignee: "*",
      per_page: 100,
      state: "open",
      owner,
      repo,
    })
  );

  return z
    .array(issueResponse)
    .parse(listed ?? [])
    .filter((issue) => issue.pull_request === undefined)
    .map(claimOf);
};

/**
 * Reads who works on an issue, or returns `undefined` when it is deleted or
 * was transferred to another repository, where GitHub redirects the request.
 */
export const getIssueClaim = async (
  octokit: Octokit,
  { owner, repo, issueNumber }: IssueLocation
): Promise<IssueClaim | undefined> => {
  const response = await unlessGone(() =>
    octokit.rest.issues.get({ issue_number: issueNumber, owner, repo })
  );

  if (response === undefined) {
    return undefined;
  }

  const claim = claimOf(issueResponse.parse(response.data));

  return claim.issueNumber === issueNumber &&
    isSameRepository(claim, { owner, repo })
    ? claim
    : undefined;
};

// The entries differ in their fields by kind; these are the ones an issue's
// have in common, and those of a comment and a reference.
const timelineEntry = z.object({
  body: z.string().nullish(),
  created_at: z.string(),
  event: z.string(),
  id: z.number().optional(),
  source: z
    .object({
      issue: z
        .object({
          pull_request: z.looseObject({}).optional(),
          updated_at: z.string(),
        })
        .nullish(),
    })
    .nullish(),
  updated_at: z.string().nullish(),
  user: z.object({ login: z.string() }).nullish(),
});

/**
 * Lists what happened on an issue, oldest first. GitHub records no entry for
 * a change of the issue's status.
 */
export const listIssueTimeline = async (
  octokit: Octokit,
  { owner, repo, issueNumber }: IssueLocation
): Promise<IssueTimelineEntry[]> => {
  const entries = await octokit.paginate(
    octokit.rest.issues.listEventsForTimeline,
    { issue_number: issueNumber, per_page: 100, owner, repo }
  );

  return z
    .array(timelineEntry)
    .parse(entries)
    .map(({ created_at: createdAt, updated_at: updatedAt, ...entry }) => ({
      at: new Date(createdAt),
      comment:
        entry.event === "commented" && entry.id !== undefined
          ? {
              author: entry.user?.login,
              body: entry.body ?? "",
              id: entry.id,
            }
          : undefined,
      event: entry.event,
      pullRequestUpdatedAt:
        entry.source?.issue?.pull_request === undefined
          ? undefined
          : new Date(entry.source.issue.updated_at),
      updatedAt:
        updatedAt === null || updatedAt === undefined
          ? undefined
          : new Date(updatedAt),
    }));
};

/** What only the GraphQL API tells of an issue that somebody claims. */
export interface IssueClaimDetails {
  /**
   * Whether merging an open pull request, a draft included, will close it: one
   * that says so in its description, or that someone linked by hand.
   */
  hasClosingPullRequest: boolean;
  /** When its description was last edited, unset when nobody did. */
  bodyEditedAt?: Date;
}

const claimDetails = z.object({
  repository: z.object({
    issue: z.object({
      closedByPullRequestsReferences: z
        .object({ nodes: z.array(z.object({ state: z.string() }).nullable()) })
        .nullable(),
      lastEditedAt: z.string().nullable(),
    }),
  }),
});

/**
 * Reads what the REST API does not tell of an issue: whether an open pull
 * request will close it, and when its description was last edited, of which
 * its timeline has no entry.
 */
export const getIssueClaimDetails = async (
  octokit: Octokit,
  { owner, repo, issueNumber }: IssueLocation
): Promise<IssueClaimDetails> => {
  const response = await octokit.graphql(
    `query ($owner: String!, $repo: String!, $number: Int!) {
      repository(owner: $owner, name: $repo) {
        issue(number: $number) {
          lastEditedAt
          closedByPullRequestsReferences(first: 100, includeClosedPrs: false) {
            nodes { state }
          }
        }
      }
    }`,
    { number: issueNumber, owner, repo }
  );

  const { issue } = claimDetails.parse(response).repository;

  return {
    bodyEditedAt:
      issue.lastEditedAt === null ? undefined : new Date(issue.lastEditedAt),
    hasClosingPullRequest: (
      issue.closedByPullRequestsReferences?.nodes ?? []
    ).some((pullRequest) => pullRequest?.state === "OPEN"),
  };
};

/**
 * Removes every assignee of an issue and gives it a status, by name, in one
 * request, which GitHub applies in full or not at all.
 *
 * Giving a closed issue an open status reopens it, and GitHub cannot make the
 * write conditional, so read the issue right before.
 */
export const releaseIssueClaim = async (
  octokit: Octokit,
  { owner, repo, issueNumber, status }: IssueLocation & { status: string }
): Promise<void> => {
  const { data } = await octokit.rest.issues.update({
    assignees: [],
    issue_number: issueNumber,
    owner,
    repo,
    status,
  });

  const claim = claimOf(issueResponse.parse(data));

  // GitHub ignores what it cannot save.
  if (claim.assignees.length > 0 || claim.status !== status) {
    throw new Error("GitHub did not save the release of the issue");
  }
};
