import type { Octokit } from "@octokit/rest";

import type { RepositoryName } from "./repository-name.ts";

/** The reactions GitHub offers. */
export type ReactionContent =
  | "+1"
  | "-1"
  | "confused"
  | "eyes"
  | "heart"
  | "hooray"
  | "laugh"
  | "rocket";

export interface EnsureIssueCommentReactionOptions extends RepositoryName {
  /** The comment, on an issue or in a pull request's conversation. */
  commentId: number;
  content: ReactionContent;
}

export interface EnsureIssueCommentReactionResult {
  /** The reaction's ID. */
  id: number;
  /** `false` when the token's account had reacted that way before. */
  created: boolean;
}

/**
 * Reacts to a comment as the token's account, unless it already has. GitHub
 * keeps one reaction of a kind from each account and answers another request
 * for it with the one in place, so concurrent runs cannot add a second one
 * either, and nothing is read first.
 */
export const ensureIssueCommentReaction = async (
  octokit: Octokit,
  { owner, repo, commentId, content }: EnsureIssueCommentReactionOptions
): Promise<EnsureIssueCommentReactionResult> => {
  const { data, status } = await octokit.rest.reactions.createForIssueComment({
    comment_id: commentId,
    content,
    owner,
    repo,
  });

  return { created: status === 201, id: data.id };
};
