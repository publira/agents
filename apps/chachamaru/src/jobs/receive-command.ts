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

/**
 * Shows on the comment that the bot received its command. A job calls it once
 * it knows that the comment gives the command and that its author may, before
 * it does anything else. It never throws: a job goes on without the
 * acknowledgement.
 */
export type AcknowledgeCommand = () => Promise<void>;

export interface ReceiveCommandOptions {
  octokit: Octokit;
  owner: string;
  repo: string;
  /** The App's bot login, which a command mentions. */
  botLogin: string;
  comment: CommandComment;
  acknowledge: AcknowledgeCommand;
}

/**
 * Why a comment does not count as a maintainer's command, or `undefined` when
 * it does: a person who can write to the repository gave the command, as
 * `isBotCommand` reads it. The maintainer may be the pull request's author.
 */
const findCommandRefusal = async (
  command: BotCommand,
  { octokit, owner, repo, botLogin, comment }: ReceiveCommandOptions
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

/**
 * What the job of every command starts with: acknowledges a comment that
 * counts as a maintainer's command, whatever the job then makes of it, or
 * returns why the comment does not count.
 */
export const receiveCommand = async (
  command: BotCommand,
  options: ReceiveCommandOptions
): Promise<string | undefined> => {
  const refusal = await findCommandRefusal(command, options);

  if (refusal === undefined) {
    await options.acknowledge();
  }

  return refusal;
};
