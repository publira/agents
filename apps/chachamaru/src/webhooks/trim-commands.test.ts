import { createGitHubClient } from "@publira/github";
import type { GitHubApp } from "@publira/github";
import { describe, expect, it, vi } from "vitest";

import type { trimAfterTrailers } from "#jobs/trim-after-trailers.ts";
import type { Log } from "#runtime/log.ts";

import { createTrimCommandHandlers } from "./trim-commands.ts";

const BOT = "chachamaru-bot[bot]";
const COMMAND = "@chachamaru-bot trim-after-trailers";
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

  const trim = vi.fn<typeof trimAfterTrailers>(() =>
    Promise.resolve({ headSha: "head", removedLength: 75, status: "trimmed" })
  );

  const handlers = createTrimCommandHandlers({
    readSettings: () => ({ dryRun: false, renovateAutoMerge: false }),
    trim,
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
    { deadline: 0, app, log }
  );

  return { log, trim };
};

describe(createTrimCommandHandlers, () => {
  it("passes the command to the job", async () => {
    const { log, trim } = await deliver(COMMAND);

    expect(trim).toHaveBeenCalledWith({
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
      repo: "agents",
      octokit,
    });
    expect(log).toHaveBeenCalledWith(
      "info",
      "Trim command evaluated",
      expect.objectContaining({
        job: "trim-after-trailers",
        modelInvoked: false,
        pullRequest: 70,
        removedLength: 75,
        requestAuthor: "ykzts",
        requestComment: 50,
        status: "trimmed",
      })
    );
  });

  it("ignores another command", async () => {
    const { log, trim } = await deliver("@chachamaru-bot approve");

    expect(trim).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });
});
