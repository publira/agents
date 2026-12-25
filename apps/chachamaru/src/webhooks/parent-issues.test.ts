import { createGitHubClient } from "@publira/github";
import type { GitHubApp, WebhookDelivery } from "@publira/github";
import { describe, expect, it, vi } from "vitest";

import type { closeCompletedParentIssue } from "#jobs/close-completed-parent-issue.ts";
import type { startParentIssue } from "#jobs/start-parent-issue.ts";
import type { Log } from "#runtime/log.ts";
import type { Settings } from "#runtime/settings.ts";

import { createParentIssueHandlers } from "./parent-issues.ts";

const BOT = "chachamaru-bot[bot]";

type Json =
  | boolean
  | number
  | string
  | null
  | readonly Json[]
  | { readonly [key: string]: Json | undefined };

// publira/agents#52 is a sub-issue of publira/publira#3408, and #53 has no
// parent.
const installationOctokit = createGitHubClient({
  fetch: (input) =>
    Promise.resolve(
      new URL(String(input)).pathname ===
        "/repos/publira/agents/issues/52/parent"
        ? Response.json({
            number: 3408,
            repository_url: "https://api.github.com/repos/publira/publira",
          })
        : Response.json({ message: "Not Found" }, { status: 404 })
    ),
});

const repositoryOctokit = createGitHubClient();

const issue = (repo: string, number: number, category?: string) => ({
  number,
  repository_url: `https://api.github.com/repos/publira/${repo}`,
  status: category === undefined ? null : { category, id: 1, name: "" },
});

const setup = ({
  installed = true,
  settings = {},
}: { installed?: boolean; settings?: Partial<Settings> } = {}) => {
  const close = vi.fn<typeof closeCompletedParentIssue>(() =>
    Promise.resolve({ reason: "it has no sub-issues", status: "left" })
  );

  const start = vi.fn<typeof startParentIssue>(() =>
    Promise.resolve({ status: "started", subIssues: 2 })
  );

  const app: GitHubApp = {
    getBotLogin: () => Promise.resolve(BOT),
    getInstallationOctokit: () => Promise.resolve(installationOctokit),
    getRepositoryOctokit: () =>
      installed
        ? Promise.resolve(repositoryOctokit)
        : Promise.reject(
            Object.assign(new Error("Not Found"), { status: 404 })
          ),
    octokit: createGitHubClient(),
  };

  return {
    close,
    start,
    context: { app, log: vi.fn<Log>() },
    handlers: createParentIssueHandlers({
      close,
      start,
      readSettings: () => ({
        dryRun: false,
        renovateAutoMerge: false,
        ...settings,
      }),
    }),
  };
};

const delivery = (
  name: string,
  payload: Readonly<Record<string, Json>>
): WebhookDelivery => ({
  id: "delivery-1",
  payload: {
    installation: { id: 42 },
    repository: { name: "agents", owner: { login: "publira" } },
    ...payload,
  },
  name,
});

describe("issues", () => {
  it("evaluates the parent of a closed issue, in its own repository", async () => {
    const { close, context, handlers } = setup({ settings: { dryRun: true } });

    await handlers.issues(
      delivery("issues", { action: "closed", issue: issue("agents", 52) }),
      context
    );

    expect(close).toHaveBeenCalledWith({
      author: BOT,
      dryRun: true,
      issueNumber: 3408,
      octokit: repositoryOctokit,
      owner: "publira",
      repo: "publira",
    });
    expect(context.log).toHaveBeenCalledWith(
      "info",
      "Parent issue evaluated",
      expect.objectContaining({
        installation: 42,
        issue: 3408,
        job: "close-completed-parent-issue",
        modelInvoked: false,
        owner: "publira",
        repo: "publira",
        status: "left",
        subIssue: "publira/agents#52",
      })
    );
  });

  it("does not start the parent of a closed issue", async () => {
    const { start, context, handlers } = setup();

    await handlers.issues(
      delivery("issues", { action: "closed", issue: issue("agents", 52) }),
      context
    );

    expect(start).not.toHaveBeenCalled();
  });

  it.each([
    ["In progress", "started"],
    ["Done", "completed"],
  ])(
    "starts the parent of an issue whose status changed to %s",
    async (name, category) => {
      const { close, start, context, handlers } = setup({
        settings: { dryRun: true },
      });

      await handlers.issues(
        delivery("issues", {
          action: "status_changed",
          issue: issue("agents", 52, category),
          status: { id: 1, category, name },
        }),
        context
      );

      expect(start).toHaveBeenCalledWith({
        dryRun: true,
        issueNumber: 3408,
        octokit: repositoryOctokit,
        owner: "publira",
        repo: "publira",
      });
      // A status write reopens a parent closed in the meantime.
      expect(close).toHaveBeenCalledWith({
        author: BOT,
        dryRun: true,
        issueNumber: 3408,
        octokit: repositoryOctokit,
        owner: "publira",
        repo: "publira",
      });
      expect(context.log).toHaveBeenCalledWith(
        "info",
        "Parent issue evaluated",
        expect.objectContaining({
          closeStatus: "left",
          issue: 3408,
          job: "start-parent-issue",
          modelInvoked: false,
          status: "started",
          subIssue: "publira/agents#52",
          subIssues: 2,
        })
      );
    }
  );

  it.each([
    ["Todo", "planned"],
    ["Not planned", "not_planned"],
  ])("ignores an issue whose status changed to %s", async (name, category) => {
    const { start, context, handlers } = setup();

    await handlers.issues(
      delivery("issues", {
        action: "status_changed",
        issue: issue("agents", 52, category),
        status: { id: 1, category, name },
      }),
      context
    );

    expect(start).not.toHaveBeenCalled();
  });

  it("leaves a parent in a repository the App is not installed on", async () => {
    const { close, context, handlers } = setup({ installed: false });

    await handlers.issues(
      delivery("issues", { action: "closed", issue: issue("agents", 52) }),
      context
    );

    expect(close).not.toHaveBeenCalled();
    expect(context.log).toHaveBeenCalledWith(
      "info",
      "Parent issue left: the App is not installed on its repository",
      expect.objectContaining({ issue: 3408, status: "left" })
    );
  });

  it.each([
    ["an issue without a parent", "closed", 53],
    ["an issue that was reopened", "reopened", 52],
  ])("ignores %s", async (_, action, number) => {
    const { close, context, handlers } = setup();

    await handlers.issues(
      delivery("issues", { action, issue: issue("agents", number) }),
      context
    );

    expect(close).not.toHaveBeenCalled();
  });

  it("logs a failed evaluation, and passes the failure on", async () => {
    const { close, context, handlers } = setup();
    close.mockRejectedValue(
      Object.assign(new Error("Server Error"), { status: 500 })
    );

    await expect(
      handlers.issues(
        delivery("issues", { action: "closed", issue: issue("agents", 52) }),
        context
      )
    ).rejects.toMatchObject({ message: "Server Error", status: 500 });

    expect(context.log).toHaveBeenCalledWith(
      "error",
      "Parent issue evaluation failed",
      expect.objectContaining({
        error: "Server Error",
        issue: 3408,
        status: 500,
      })
    );
  });
});

describe("sub_issues", () => {
  it("evaluates a parent whose sub-issue was removed", async () => {
    const { close, context, handlers } = setup();

    await handlers.sub_issues(
      delivery("sub_issues", {
        action: "sub_issue_removed",
        parent_issue: issue("agents", 51),
        sub_issue: issue("publira", 3500),
      }),
      context
    );

    expect(close).toHaveBeenCalledWith(
      expect.objectContaining({
        issueNumber: 51,
        octokit: installationOctokit,
        owner: "publira",
        repo: "agents",
      })
    );
  });

  it("starts a parent that got a sub-issue already started", async () => {
    const { start, context, handlers } = setup();

    await handlers.sub_issues(
      delivery("sub_issues", {
        action: "sub_issue_added",
        parent_issue: issue("agents", 51),
        sub_issue: issue("agents", 52, "started"),
      }),
      context
    );

    expect(start).toHaveBeenCalledWith(
      expect.objectContaining({
        issueNumber: 51,
        octokit: installationOctokit,
        owner: "publira",
        repo: "agents",
      })
    );
  });

  it("evaluates the close again for a parent it left", async () => {
    const { close, start, context, handlers } = setup();
    start.mockResolvedValue({ reason: "it is closed", status: "left" });

    await handlers.sub_issues(
      delivery("sub_issues", {
        action: "sub_issue_added",
        parent_issue: issue("agents", 51),
        sub_issue: issue("agents", 52, "started"),
      }),
      context
    );

    // A redelivery finds the parent already started, and still has to close
    // one that a failed evaluation left reopened.
    expect(close).toHaveBeenCalledWith(
      expect.objectContaining({ issueNumber: 51, owner: "publira" })
    );
    expect(context.log).toHaveBeenCalledWith(
      "info",
      "Parent issue evaluated",
      expect.objectContaining({ closeStatus: "left", status: "left" })
    );
  });

  it.each([
    ["not started", "planned"],
    ["without a status", undefined],
  ])("ignores a sub-issue that was added %s", async (_, category) => {
    const { close, start, context, handlers } = setup();

    await handlers.sub_issues(
      delivery("sub_issues", {
        action: "sub_issue_added",
        parent_issue: issue("agents", 51),
        sub_issue: issue("agents", 52, category),
      }),
      context
    );

    expect(close).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });
});
