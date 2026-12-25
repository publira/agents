import { createGitHubClient } from "@publira/github";
import type { GitHubApp } from "@publira/github";
import { describe, expect, it, vi } from "vitest";

import type {
  completeIssueMetadata,
  IssueClassifier,
} from "#jobs/complete-issue-metadata.ts";
import type { Log } from "#runtime/log.ts";

import { createOpenedIssueHandlers } from "./opened-issues.ts";

const octokit = createGitHubClient();

const setup = (dryRun = false) => {
  const complete = vi.fn<typeof completeIssueMetadata>(() =>
    Promise.resolve({ reason: "nothing is missing", status: "left" })
  );

  const classifier = vi.fn<IssueClassifier>();
  const log = vi.fn<Log>();

  const app: GitHubApp = {
    getBotLogin: () => Promise.resolve("chachamaru-bot[bot]"),
    getInstallationOctokit: () => Promise.resolve(octokit),
    getRepositoryOctokit: () => Promise.resolve(octokit),
    octokit,
  };

  const handlers = createOpenedIssueHandlers({
    readSettings: () => ({ dryRun, renovateAutoMerge: false }),
    classifier,
    complete,
  });

  const deliver = (action: string) =>
    handlers.issues(
      {
        id: "delivery",
        name: "issues",
        payload: {
          action,
          installation: { id: 7 },
          issue: { number: 465 },
          repository: { name: "agents", owner: { login: "publira" } },
        },
      },
      { app, log }
    );

  return { classifier, complete, deliver, log };
};

describe(createOpenedIssueHandlers, () => {
  it("completes the metadata of an opened issue", async () => {
    const { classifier, complete, deliver, log } = setup(true);

    await deliver("opened");

    expect(complete).toHaveBeenCalledExactlyOnceWith({
      askOptional: true,
      dryRun: true,
      issueNumber: 465,
      owner: "publira",
      repo: "agents",
      classifier,
      octokit,
    });
    expect(log).toHaveBeenCalledExactlyOnceWith(
      "info",
      "Issue metadata evaluated",
      expect.objectContaining({
        installation: 7,
        issue: 465,
        job: "complete-issue-metadata",
        modelInvoked: false,
        reason: "nothing is missing",
        status: "left",
      })
    );
  });

  it.each(["closed", "edited", "field_added", "labeled", "typed"])(
    "ignores an issue that was %s",
    async (action) => {
      const { complete, deliver } = setup();

      await deliver(action);

      expect(complete).not.toHaveBeenCalled();
    }
  );

  it("logs a failure, and passes it on", async () => {
    const { complete, deliver, log } = setup();
    complete.mockRejectedValue(new Error("Server Error"));

    await expect(deliver("opened")).rejects.toThrow("Server Error");

    expect(log).toHaveBeenCalledExactlyOnceWith(
      "error",
      "Issue metadata completion failed",
      expect.objectContaining({ error: "Server Error" })
    );
  });
});
