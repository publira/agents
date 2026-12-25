import { createGitHubClient } from "@publira/github";
import type { GitHubApp, WebhookDelivery } from "@publira/github";
import { describe, expect, it, vi } from "vitest";

import type { clearWaitingForReleaseLabels } from "#jobs/clear-waiting-for-release-labels.ts";
import type { Log } from "#runtime/log.ts";

import { createReleaseHandlers } from "./releases.ts";

const BOT = "chachamaru-bot[bot]";
const octokit = createGitHubClient();

type ClearedIssues = Awaited<
  ReturnType<typeof clearWaitingForReleaseLabels>
>["issues"];

const CLEARED: ClearedIssues[number] = {
  comment: { created: true, id: 1099 },
  issue: 10,
  labeledAt: "2026-12-13T00:00:00.000Z",
  status: "cleared",
};

const FAILED: ClearedIssues[number] = {
  error: "Forbidden",
  errorStatus: 403,
  issue: 9,
  status: "failed",
};

const setup = (issues: ClearedIssues = [CLEARED]) => {
  const clear = vi.fn<typeof clearWaitingForReleaseLabels>(() =>
    Promise.resolve({ issues, taggedSha: "tagged" })
  );

  const app: GitHubApp = {
    getBotLogin: () => Promise.resolve(BOT),
    getInstallationOctokit: () => Promise.resolve(octokit),
    getRepositoryOctokit: () => Promise.resolve(octokit),
    octokit,
  };

  return {
    clear,
    context: { app, log: vi.fn<Log>() },
    handlers: createReleaseHandlers({
      clear,
      readSettings: () => ({ dryRun: true, renovateAutoMerge: false }),
    }),
  };
};

const delivery = (action: string, prerelease = false): WebhookDelivery => ({
  id: "delivery-1",
  name: "release",
  payload: {
    action,
    installation: { id: 42 },
    release: {
      prerelease,
      html_url: "https://github.com/publira/agents/releases/tag/v1.2.0",
      tag_name: "v1.2.0",
    },
    repository: {
      default_branch: "main",
      name: "agents",
      owner: { login: "publira" },
    },
  },
});

describe("release", () => {
  it("clears the label in the repository that published the release", async () => {
    const { clear, context, handlers } = setup();

    await handlers.release(delivery("published"), context);

    expect(clear).toHaveBeenCalledWith({
      author: BOT,
      defaultBranch: "main",
      dryRun: true,
      owner: "publira",
      release: {
        tag: "v1.2.0",
        url: "https://github.com/publira/agents/releases/tag/v1.2.0",
      },
      repo: "agents",
      octokit,
    });
    expect(context.log).toHaveBeenCalledWith(
      "info",
      "Waiting-for-release label evaluated",
      expect.objectContaining({
        comment: 1099,
        dryRun: true,
        installation: 42,
        issue: 10,
        job: "clear-waiting-for-release-labels",
        modelInvoked: false,
        owner: "publira",
        release: "v1.2.0",
        repo: "agents",
        status: "cleared",
        taggedSha: "tagged",
      })
    );
    expect(context.log).toHaveBeenCalledWith(
      "info",
      "Release evaluated",
      expect.objectContaining({ issues: 1 })
    );
  });

  it("logs an issue that failed beside the others, and passes the failure on", async () => {
    const { context, handlers } = setup([CLEARED, FAILED]);

    await expect(
      handlers.release(delivery("published"), context)
    ).rejects.toThrow(
      "Waiting-for-release label evaluation failed for 1 of 2 issues"
    );

    expect(context.log).toHaveBeenCalledWith(
      "info",
      "Waiting-for-release label evaluated",
      expect.objectContaining({ issue: 10, status: "cleared" })
    );
    expect(context.log).toHaveBeenCalledWith(
      "error",
      "Waiting-for-release label evaluation failed",
      expect.objectContaining({ errorStatus: 403, issue: 9, status: "failed" })
    );
    expect(context.log).toHaveBeenCalledWith(
      "info",
      "Release evaluated",
      expect.objectContaining({ issues: 2 })
    );
  });

  it.each(["created", "released", "prereleased", "edited"])(
    "ignores a release that was %s",
    async (action) => {
      const { clear, context, handlers } = setup();

      await handlers.release(delivery(action), context);

      expect(clear).not.toHaveBeenCalled();
    }
  );

  it("leaves the label when the release is a prerelease", async () => {
    const { clear, context, handlers } = setup();

    await handlers.release(delivery("published", true), context);

    expect(clear).not.toHaveBeenCalled();
    expect(context.log).toHaveBeenCalledExactlyOnceWith(
      "info",
      "Release skipped",
      expect.objectContaining({
        job: "clear-waiting-for-release-labels",
        modelInvoked: false,
        reason: "the release is a prerelease",
        release: "v1.2.0",
        status: "left",
      })
    );
  });

  it("logs a failed evaluation, and passes the failure on", async () => {
    const { clear, context, handlers } = setup();
    clear.mockRejectedValue(
      Object.assign(new Error("Not Found"), { status: 404 })
    );

    await expect(
      handlers.release(delivery("published"), context)
    ).rejects.toMatchObject({ message: "Not Found", status: 404 });

    expect(context.log).toHaveBeenCalledWith(
      "error",
      "Release evaluation failed",
      expect.objectContaining({
        error: "Not Found",
        release: "v1.2.0",
        status: 404,
      })
    );
  });
});
