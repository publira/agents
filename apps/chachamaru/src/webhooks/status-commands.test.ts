import { createGitHubClient } from "@publira/github";
import type { GitHubApp } from "@publira/github";
import { describe, expect, it, vi } from "vitest";

import type { answerStatusCommand } from "#jobs/answer-status-command.ts";
import type { Log } from "#runtime/log.ts";

import { createStatusCommandHandlers } from "./status-commands.ts";

const BOT = "chachamaru-bot[bot]";
const COMMAND = "@chachamaru-bot status";
const URL = "https://github.com/publira/agents/pull/70#issuecomment-50";

const octokit = createGitHubClient();

const deliver = async (body: string) => {
  const app: GitHubApp = {
    getBotLogin: () => Promise.resolve(BOT),
    getInstallationOctokit: () => Promise.resolve(octokit),
    getRepositoryOctokit: () => Promise.reject(new Error("unused")),
    octokit: createGitHubClient(),
  };

  const log = vi.fn<Log>();

  const answer = vi.fn<typeof answerStatusCommand>(() =>
    Promise.resolve({
      comment: { created: true, id: 200 },
      headSha: "head",
      status: "answered",
    })
  );

  const handlers = createStatusCommandHandlers({
    readSettings: () => ({ dryRun: false, renovateAutoMerge: true }),
    answer,
  });

  await handlers.issue_comment(
    {
      id: "delivery-1",
      name: "issue_comment",
      payload: {
        action: "created",
        comment: {
          created_at: "2026-12-23T06:10:00Z",
          html_url: URL,
          id: 50,
          user: { login: "ykzts", type: "User" },
          body,
        },
        installation: { id: 42 },
        issue: { number: 70, pull_request: {} },
        repository: { name: "agents", owner: { login: "publira" } },
      },
    },
    { app, log }
  );

  return { answer, log };
};

describe(createStatusCommandHandlers, () => {
  it("passes the command and the settings to the job", async () => {
    const { answer, log } = await deliver(COMMAND);

    expect(answer).toHaveBeenCalledWith({
      acknowledge: expect.any(Function),
      botLogin: BOT,
      comment: {
        author: { login: "ykzts", type: "User" },
        body: COMMAND,
        createdAt: new Date("2026-12-23T06:10:00Z"),
        id: 50,
        url: URL,
      },
      dryRun: false,
      owner: "publira",
      pullNumber: 70,
      renovateAutoMerge: true,
      repo: "agents",
      octokit,
    });
    expect(log).toHaveBeenCalledWith(
      "info",
      "Status command evaluated",
      expect.objectContaining({
        comment: 200,
        commentCreated: true,
        headSha: "head",
        job: "answer-status-command",
        modelInvoked: false,
        pullRequest: 70,
        requestAuthor: "ykzts",
        requestComment: 50,
        status: "answered",
      })
    );
  });

  it("ignores another command", async () => {
    const { answer, log } = await deliver("@chachamaru-bot approve");

    expect(answer).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });
});
