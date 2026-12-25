import { createGitHubClient } from "@publira/github";
import type { GitHubApp, WebhookDelivery } from "@publira/github";
import { CODEX_LOGIN } from "@publira/maintenance-policies";
import { describe, expect, it, vi } from "vitest";

import type { approveOnCodexReview } from "#jobs/approve-on-codex-review.ts";
import type { Log } from "#runtime/log.ts";

import { createCodexReviewHandlers } from "./codex-reviews.ts";

const BOT = "chachamaru-bot[bot]";
const SUMMARY = "<!-- codex-pull-request-review-summary -->\n...";

const octokit = createGitHubClient();

const setup = ({
  dryRun = false,
  approve = vi.fn<typeof approveOnCodexReview>(() =>
    Promise.resolve({
      headSha: "head",
      review: { created: true, id: 100 },
      status: "approved",
      summaryId: 60,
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
    handlers: createCodexReviewHandlers({
      approve,
      readSettings: () => ({ dryRun, renovateAutoMerge: false }),
    }),
    approve,
    log,
  };
};

const delivery = ({
  action = "edited",
  pullRequest = true,
  body = SUMMARY,
  login = CODEX_LOGIN,
} = {}): WebhookDelivery => ({
  id: "delivery-1",
  name: "issue_comment",
  payload: {
    action,
    comment: { id: 60, user: { login }, body },
    installation: { id: 42 },
    issue: {
      number: 70,
      ...(pullRequest && { pull_request: { url: "https://api.github.com" } }),
    },
    repository: { name: "agents", owner: { login: "publira" } },
  },
});

describe(createCodexReviewHandlers, () => {
  it.each(["created", "edited"])(
    "passes a pull request to the job when Codex's summary is %s",
    async (action) => {
      const { approve, context, handlers, log } = setup({ dryRun: true });

      await handlers.issue_comment(delivery({ action }), context);

      expect(approve).toHaveBeenCalledWith({
        botLogin: BOT,
        dryRun: true,
        owner: "publira",
        pullNumber: 70,
        repo: "agents",
        octokit,
      });
      expect(log).toHaveBeenCalledWith(
        "info",
        "Codex review evaluated",
        expect.objectContaining({
          codexSummary: 60,
          dryRun: true,
          headSha: "head",
          installation: 42,
          job: "approve-on-codex-review",
          modelInvoked: false,
          pullRequest: 70,
          review: 100,
          status: "approved",
        })
      );
    }
  );

  it.each([
    ["a deleted summary", { action: "deleted" }],
    ["a comment on an issue", { pullRequest: false }],
    ["another comment by Codex", { body: "Codex Review: no major issues." }],
    ["a copy of the summary by someone else", { login: "ykzts" }],
  ])("ignores %s", async (_label, options) => {
    const { approve, context, handlers, log } = setup();

    await handlers.issue_comment(delivery(options), context);

    expect(approve).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it("warns when Codex's threads could not be resolved", async () => {
    const { context, handlers, log } = setup({
      approve: vi.fn<typeof approveOnCodexReview>(() =>
        Promise.resolve({
          headSha: "head",
          review: { created: true, id: 100 },
          status: "approved",
          summaryId: 60,
          threads: { failure: { error: "Forbidden", status: 403 } },
        })
      ),
    });

    await handlers.issue_comment(delivery(), context);

    expect(log).toHaveBeenCalledWith(
      "warn",
      "Codex review evaluated",
      expect.objectContaining({
        resolveError: "Forbidden",
        resolveErrorStatus: 403,
        status: "approved",
      })
    );
  });

  it("warns when the approval stands but the dismissed ones stay expanded", async () => {
    const { context, handlers, log } = setup({
      approve: vi.fn<typeof approveOnCodexReview>(() =>
        Promise.resolve({
          headSha: "head",
          outdatedReviews: { error: "Forbidden", status: 403 },
          review: { created: true, id: 100 },
          status: "approved",
          summaryId: 60,
        })
      ),
    });

    await handlers.issue_comment(delivery(), context);

    expect(log).toHaveBeenCalledWith(
      "warn",
      "Codex review evaluated",
      expect.objectContaining({
        minimizeError: "Forbidden",
        minimizeErrorStatus: 403,
        status: "approved",
      })
    );
  });

  it("logs a job that threw, and passes the failure on", async () => {
    const { context, handlers, log } = setup({
      approve: vi.fn<typeof approveOnCodexReview>(() =>
        Promise.reject(new Error("Server Error"))
      ),
    });

    await expect(handlers.issue_comment(delivery(), context)).rejects.toThrow(
      "Server Error"
    );

    expect(log).toHaveBeenCalledWith(
      "error",
      "Codex review evaluation failed",
      expect.objectContaining({ error: "Server Error", modelInvoked: false })
    );
  });
});
