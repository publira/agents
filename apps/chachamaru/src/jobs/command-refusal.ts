import { getRepositoryPermission } from "@publira/github";
import type { Octokit } from "@publira/github";
import {
  isBotCommand,
  isMaintainerPermission,
} from "@publira/maintenance-policies";
import type { AccountRef, BotCommand } from "@publira/maintenance-policies";

/** The new comment on a pull request that gives a command. */
export interface CommandComment {
  id: number;
  body: string;
  author: AccountRef;
  url: string;
  createdAt: Date;
}

export interface CommandRefusalOptions {
  octokit: Octokit;
  owner: string;
  repo: string;
  /** The App's bot login, which a command mentions. */
  botLogin: string;
  comment: CommandComment;
}

/**
 * Why a comment does not count as a maintainer's command, or `undefined` when
 * it does: a person who can write to the repository gave the command, as
 * `isBotCommand` reads it. The maintainer may be the pull request's author.
 */
export const findCommandRefusal = async (
  command: BotCommand,
  { octokit, owner, repo, botLogin, comment }: CommandRefusalOptions
): Promise<string | undefined> => {
  if (comment.author.type !== "User") {
    return "the comment is not by a person";
  }

  if (!isBotCommand(comment.body, command, botLogin)) {
    return "the comment is not the command";
  }

  const permission = await getRepositoryPermission(octokit, {
    owner,
    repo,
    username: comment.author.login,
  });

  if (permission === undefined) {
    return "the author's permission on the repository cannot be read";
  }

  return isMaintainerPermission(permission)
    ? undefined
    : "the author cannot write to the repository";
};
