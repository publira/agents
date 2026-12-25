import { createGitHubClient } from "@publira/github";
import type { GitHubApp, WebhookDelivery } from "@publira/github";
import { describe, expect, it, vi } from "vitest";

import type { labelReviewSize } from "#jobs/label-review-size.ts";
import type { Log } from "#runtime/log.ts";

import { createReviewSizeLabelHandlers } from "./review-size-labels.ts";

const octokit = createGitHubClient();

const setup = (
  label = vi.fn<typeof labelReviewSize>(() =>
    Promise.resolve({ label: "size/s", score: 80, status: "would-add" })
  )
) => {
  const app: GitHubApp = {
    getBotLogin: () => Promise.reject(new Error("unused")),
    getInstallationOctokit: () => Promise.resolve(octokit),
    getRepositoryOctokit: () => Promise.reject(new Error("unused")),
    octokit: createGitHubClient(),
  };

  return {
    context: { app, log: vi.fn<Log>() },
    handlers: createReviewSizeLabelHandlers({
      label,
      readSettings: () => ({ dryRun: true, renovateAutoMerge: false }),
    }),
    label,
  };
};

const delivery = (action: string): WebhookDelivery => ({
  id: "delivery-1",
  name: "pull_request",
  payload: {
    action,
    installation: { id: 42 },
    pull_request: { number: 70 },
    repository: { name: "publira", owner: { login: "publira" } },
  },
});

const fields = {
  dryRun: true,
  installation: 42,
  job: "label-review-size",
  modelInvoked: false,
  owner: "publira",
  pullRequest: 70,
  repo: "publira",
};

describe(createReviewSizeLabelHandlers, () => {
  it.each(["opened", "ready_for_review"])(
    "labels a pull request on %s",
    async (action) => {
      const { context, handlers, label } = setup();

      await handlers.pull_request(delivery(action), context);

      expect(label).toHaveBeenCalledWith({
        octokit,
        dryRun: true,
        owner: "publira",
        pullNumber: 70,
        repo: "publira",
      });
      expect(context.log).toHaveBeenCalledWith(
        "info",
        "Review size label evaluated",
        {
          ...fields,
          label: "size/s",
          reason: undefined,
          score: 80,
          status: "would-add",
        }
      );
    }
  );

  it.each(["synchronize", "edited", "reopened", "labeled"])(
    "leaves a pull request alone on %s",
    async (action) => {
      const { context, handlers, label } = setup();

      await handlers.pull_request(delivery(action), context);

      expect(label).not.toHaveBeenCalled();
      expect(context.log).not.toHaveBeenCalled();
    }
  );

  it("logs a failure, and passes it on", async () => {
    const { context, handlers } = setup(
      vi.fn<typeof labelReviewSize>(() =>
        Promise.reject(Object.assign(new Error("Forbidden"), { status: 403 }))
      )
    );

    await expect(
      handlers.pull_request(delivery("opened"), context)
    ).rejects.toThrow("Forbidden");

    expect(context.log).toHaveBeenCalledWith(
      "error",
      "Review size label evaluation failed",
      { ...fields, error: "Forbidden", status: 403 }
    );
  });
});
