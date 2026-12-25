import { createGitHubClient } from "@publira/github";
import type { GitHubApp, WebhookDelivery } from "@publira/github";
import { describe, expect, it, vi } from "vitest";

import type { approveOnCodexReview } from "#jobs/approve-on-codex-review.ts";
import type { commentOnUnknownConfigFiles } from "#jobs/comment-on-unknown-config-files.ts";
import type { labelAgentAssistedPullRequest } from "#jobs/label-agent-assisted-pull-request.ts";
import type { readReviewedPullRequest } from "#jobs/read-reviewed-pull-request.ts";
import type { requestChanges } from "#jobs/request-changes.ts";
import type { Log } from "#runtime/log.ts";

import { createAgentAssistedPullRequestHandlers } from "./agent-assisted-pull-requests.ts";

const octokit = createGitHubClient();
const BOT = "chachamaru-bot[bot]";

const pullRequest = {
  author: "ykzts",
  body: "",
  changedFileCount: 0,
  commitCount: 0,
  commits: [],
  configFiles: [],
  draft: false,
  files: [],
  headSha: "head",
  labels: [],
  listedFileCount: 0,
  open: true,
  squashCommit: { reason: "it passes", result: "accepted" as const },
  title: "feat: x",
};

const forbidden = () =>
  Promise.reject(Object.assign(new Error("Forbidden"), { status: 403 }));

const setup = ({
  dryRun = false,
  approve = vi.fn<typeof approveOnCodexReview>(() =>
    Promise.resolve({
      headSha: "head",
      reason: "Codex posted no review summary",
      status: "skipped",
    })
  ),
  comment = vi.fn<typeof commentOnUnknownConfigFiles>(() =>
    Promise.resolve({
      comment: { created: true, id: 8 },
      files: [".chachamaru/regenerate.yaml"],
      headSha: "head",
      status: "commented",
    })
  ),
  label = vi.fn<typeof labelAgentAssistedPullRequest>(() =>
    Promise.resolve({ commits: 2, status: "added" })
  ),
  read = vi.fn<typeof readReviewedPullRequest>(() =>
    Promise.resolve(pullRequest)
  ),
  review = vi.fn<typeof requestChanges>(() =>
    Promise.resolve({
      commits: 2,
      files: [],
      headSha: "head",
      reason: "1 missing",
      reviews: [5],
      rules: [],
      status: "requested",
    })
  ),
} = {}) => {
  const app: GitHubApp = {
    getBotLogin: () => Promise.resolve(BOT),
    getInstallationOctokit: () => Promise.resolve(octokit),
    getRepositoryOctokit: () => Promise.reject(new Error("unused")),
    octokit: createGitHubClient(),
  };

  return {
    context: { app, log: vi.fn<Log>() },
    handlers: createAgentAssistedPullRequestHandlers({
      approve,
      comment,
      label,
      read,
      review,
      readSettings: () => ({ dryRun, renovateAutoMerge: false }),
    }),
    approve,
    comment,
    label,
    read,
    review,
  };
};

type Changes = Partial<Record<"body" | "title", { from: string }>>;

const delivery = (action: string, changes?: Changes): WebhookDelivery => ({
  id: "delivery-1",
  name: "pull_request",
  payload: {
    action,
    changes,
    installation: { id: 42 },
    pull_request: { draft: false, labels: [], number: 70 },
    repository: { name: "agents", owner: { login: "publira" } },
  },
});

const fields = {
  dryRun: true,
  installation: 42,
  modelInvoked: false,
  owner: "publira",
  pullRequest: 70,
  repo: "agents",
};

describe(createAgentAssistedPullRequestHandlers, () => {
  it.each(["opened", "ready_for_review", "synchronize"])(
    "labels and reviews a pull request from one read on %s",
    async (action) => {
      const { context, handlers, label, read, review } = setup({
        dryRun: true,
      });

      await handlers.pull_request(delivery(action), context);

      const options = {
        octokit,
        pullRequest,
        dryRun: true,
        owner: "publira",
        pullNumber: 70,
        repo: "agents",
      };

      expect(read).toHaveBeenCalledOnce();
      expect(label).toHaveBeenCalledWith(options);
      expect(review).toHaveBeenCalledWith({ ...options, reviewer: BOT });
      expect(context.log).toHaveBeenCalledWith(
        "info",
        "Agent assistance label evaluated",
        {
          ...fields,
          commits: 2,
          job: "label-agent-assisted-pull-request",
          reason: undefined,
          status: "added",
        }
      );
      expect(context.log).toHaveBeenCalledWith(
        "info",
        "Request for changes evaluated",
        {
          ...fields,
          commits: 2,
          files: [],
          headSha: "head",
          job: "request-changes",
          minimizeError: undefined,
          minimizeErrorStatus: undefined,
          minimizedReviews: undefined,
          reason: "1 missing",
          reviews: ["5"],
          rules: [],
          status: "requested",
        }
      );
    }
  );

  it("names the unknown configuration files from the same read", async () => {
    const { comment, context, handlers } = setup({ dryRun: true });

    await handlers.pull_request(delivery("synchronize"), context);

    expect(comment).toHaveBeenCalledWith({
      octokit,
      pullRequest,
      botLogin: BOT,
      dryRun: true,
      owner: "publira",
      pullNumber: 70,
      repo: "agents",
    });
    expect(context.log).toHaveBeenCalledWith(
      "info",
      "Unknown configuration files evaluated",
      {
        ...fields,
        comment: 8,
        commentCreated: true,
        files: [".chachamaru/regenerate.yaml"],
        headSha: "head",
        job: "comment-on-unknown-config-files",
        reason: undefined,
        status: "commented",
      }
    );
  });

  it.each<[string, Changes | undefined, number]>([
    ["reopened", undefined, 1],
    ["edited", { body: { from: "Old." } }, 0],
    ["edited", { title: { from: "Old" } }, 0],
  ])(
    "reviews a pull request without labelling it on %s",
    async (action, changes, comments) => {
      const { comment, context, handlers, label, review } = setup();

      await handlers.pull_request(delivery(action, changes), context);

      expect(label).not.toHaveBeenCalled();
      expect(review).toHaveBeenCalledOnce();
      expect(comment).toHaveBeenCalledTimes(comments);
    }
  );

  it.each<[string, Changes | undefined]>([
    ["closed", undefined],
    ["labeled", undefined],
    ["edited", {}],
  ])("leaves a pull request alone on %s with %o", async (action, changes) => {
    const { approve, context, handlers, label, read, review } = setup();

    await handlers.pull_request(delivery(action, changes), context);

    expect(read).not.toHaveBeenCalled();
    expect(label).not.toHaveBeenCalled();
    expect(review).not.toHaveBeenCalled();
    expect(approve).not.toHaveBeenCalled();
  });

  it("looks at Codex's review again once the disclosures are settled", async () => {
    const steps: string[] = [];

    const { approve, context, handlers } = setup({
      approve: vi.fn<typeof approveOnCodexReview>(() => {
        steps.push("approve");

        return Promise.resolve({
          headSha: "head",
          review: { created: true, id: 9 },
          status: "approved",
          summaryId: 60,
        });
      }),
      dryRun: true,
      review: vi.fn<typeof requestChanges>(async () => {
        await Promise.resolve();
        steps.push("review");

        return {
          commits: 2,
          files: [],
          headSha: "head",
          reason: "no commit discloses an agent",
          reviews: [5],
          rules: [],
          status: "dismissed",
        };
      }),
    });

    await handlers.pull_request(
      delivery("edited", { body: { from: "Old." } }),
      context
    );

    expect(steps).toStrictEqual(["review", "approve"]);
    expect(approve).toHaveBeenCalledWith({
      botLogin: BOT,
      dryRun: true,
      owner: "publira",
      pullNumber: 70,
      repo: "agents",
      octokit,
    });
    expect(context.log).toHaveBeenLastCalledWith(
      "info",
      "Codex review evaluated",
      expect.objectContaining({
        ...fields,
        codexSummary: 60,
        job: "approve-on-codex-review",
        review: 9,
        status: "approved",
      })
    );
  });

  it("logs a failed label, still reviews, and passes the failure on", async () => {
    const { approve, context, handlers, review } = setup({
      label: vi.fn<typeof labelAgentAssistedPullRequest>(forbidden),
    });

    await expect(
      handlers.pull_request(delivery("synchronize"), context)
    ).rejects.toMatchObject({ message: "Forbidden", status: 403 });

    expect(review).toHaveBeenCalledOnce();
    expect(approve).toHaveBeenCalledOnce();
    expect(context.log).toHaveBeenCalledWith(
      "error",
      "Agent assistance label evaluation failed",
      expect.objectContaining({
        error: "Forbidden",
        job: "label-agent-assisted-pull-request",
        modelInvoked: false,
        status: 403,
      })
    );
  });

  it("warns when the dismissed change request could not be minimized", async () => {
    const { context, handlers } = setup({
      review: vi.fn<typeof requestChanges>(() =>
        Promise.resolve({
          commits: 2,
          files: [],
          headSha: "head",
          reason: "no commit discloses an agent",
          resolvedReviews: { error: "Forbidden", status: 403 },
          reviews: [5],
          rules: [],
          status: "dismissed",
        })
      ),
    });

    await handlers.pull_request(delivery("reopened"), context);

    expect(context.log).toHaveBeenCalledWith(
      "warn",
      "Request for changes evaluated",
      expect.objectContaining({
        minimizeError: "Forbidden",
        minimizeErrorStatus: 403,
        status: "dismissed",
      })
    );
  });

  it("warns when Codex's threads could not be resolved", async () => {
    const { context, handlers } = setup({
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

    await handlers.pull_request(delivery("reopened"), context);

    expect(context.log).toHaveBeenCalledWith(
      "warn",
      "Codex review evaluated",
      expect.objectContaining({
        resolveError: "Forbidden",
        resolveErrorStatus: 403,
        status: "approved",
      })
    );
  });

  it("logs a failed read for every job", async () => {
    const { context, handlers, read } = setup({
      read: vi.fn<typeof readReviewedPullRequest>(forbidden),
    });

    await expect(
      handlers.pull_request(delivery("opened"), context)
    ).rejects.toThrow("Forbidden");

    expect(read).toHaveBeenCalledOnce();
    expect(context.log.mock.calls.map(([, message]) => message)).toStrictEqual([
      "Agent assistance label evaluation failed",
      "Request for changes evaluation failed",
      "Unknown configuration files evaluation failed",
      "Codex review evaluation failed",
    ]);
  });
});
