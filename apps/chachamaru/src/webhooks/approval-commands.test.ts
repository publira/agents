import { createGitHubClient } from "@publira/github";
import type { GitHubApp, WebhookDelivery } from "@publira/github";
import { describe, expect, it, vi } from "vitest";

import type { approveOnCommand } from "#jobs/approve-on-command.ts";
import type { Log } from "#runtime/log.ts";

import { createApprovalCommandHandlers } from "./approval-commands.ts";

const BOT = "chachamaru-bot[bot]";
const URL = "https://github.com/publira/agents/pull/70#issuecomment-50";

const octokit = createGitHubClient();

const setup = ({
  dryRun = false,
  approve = vi.fn<typeof approveOnCommand>(() =>
    Promise.resolve({
      headSha: "head",
      review: { created: true, id: 100 },
      status: "approved" as const,
    })
  ),
} = {}) => {
  const app: GitHubApp = {
    getBotLogin: () => Promise.resolve(BOT),
    getInstallationOctokit: () => Promise.resolve(octokit),
    getRepositoryOctokit: () => Promise.reject(new Error("unused")),
    octokit: createGitHubClient(),
  };

  const log = vi.fn<Log>();

  return {
    context: { app, log },
    handlers: createApprovalCommandHandlers({
      approve,
      readSettings: () => ({ dryRun, renovateAutoMerge: false }),
    }),
    approve,
    log,
  };
};

const delivery = ({
  action = "created",
  pullRequest = true,
  body = "@chachamaru-bot approve",
} = {}): WebhookDelivery => ({
  id: "delivery-1",
  name: "issue_comment",
  payload: {
    action,
    comment: {
      created_at: "2026-12-23T06:10:00Z",
      html_url: URL,
      id: 50,
      user: { login: "ykzts", type: "User" },
      body,
    },
    installation: { id: 42 },
    issue: {
      number: 70,
      ...(pullRequest && { pull_request: { url: "https://api.github.com" } }),
    },
    repository: { name: "agents", owner: { login: "publira" } },
  },
});

describe(createApprovalCommandHandlers, () => {
  it("passes the command on any pull request to the job", async () => {
    const { approve, context, handlers, log } = setup({ dryRun: true });

    await handlers.issue_comment(delivery(), context);

    expect(approve).toHaveBeenCalledWith({
      acknowledge: expect.any(Function),
      botLogin: BOT,
      comment: {
        author: { login: "ykzts", type: "User" },
        body: "@chachamaru-bot approve",
        createdAt: new Date("2026-12-23T06:10:00Z"),
        id: 50,
        url: URL,
      },
      dryRun: true,
      owner: "publira",
      pullNumber: 70,
      repo: "agents",
      octokit,
    });
    expect(log).toHaveBeenCalledWith(
      "info",
      "Approval command evaluated",
      expect.objectContaining({
        dryRun: true,
        headSha: "head",
        installation: 42,
        job: "approve-on-command",
        modelInvoked: false,
        pullRequest: 70,
        requestAuthor: "ykzts",
        requestComment: 50,
        review: 100,
        status: "approved",
      })
    );
  });

  it.each([
    ["an edited comment", { action: "edited" }],
    ["a comment on an issue", { pullRequest: false }],
    ["another comment", { body: "@codex review" }],
  ])("ignores %s", async (_label, options) => {
    const { approve, context, handlers, log } = setup();

    await handlers.issue_comment(delivery(options), context);

    expect(approve).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it("warns when the approval stands but the dismissed ones stay expanded", async () => {
    const { context, handlers, log } = setup({
      approve: vi.fn<typeof approveOnCommand>(() =>
        Promise.resolve({
          headSha: "head",
          outdatedReviews: { error: "Forbidden", status: 403 },
          review: { created: true, id: 100 },
          status: "approved",
        })
      ),
    });

    await handlers.issue_comment(delivery(), context);

    expect(log).toHaveBeenCalledWith(
      "warn",
      "Approval command evaluated",
      expect.objectContaining({
        minimizeError: "Forbidden",
        minimizeErrorStatus: 403,
        status: "approved",
      })
    );
  });

  it("logs a job that threw, and passes the failure on", async () => {
    const { context, handlers, log } = setup({
      approve: vi.fn<typeof approveOnCommand>(() =>
        Promise.reject(new Error("Server Error"))
      ),
    });

    await expect(handlers.issue_comment(delivery(), context)).rejects.toThrow(
      "Server Error"
    );

    expect(log).toHaveBeenCalledWith(
      "error",
      "Approval command failed",
      expect.objectContaining({ error: "Server Error", modelInvoked: false })
    );
  });
});
