import { describe, expect, it } from "vitest";

import {
  createSessionWebhookHandlers,
  createWebhookStepHandlers,
} from "./handlers.ts";

describe(createWebhookStepHandlers, () => {
  it("names each set of handlers, by the events it handles", () => {
    expect(
      Object.entries(createWebhookStepHandlers()).map(([name, handlers]) => [
        name,
        Object.keys(handlers),
      ])
    ).toStrictEqual([
      ["agent-assisted-pull-requests", ["pull_request"]],
      ["approval-commands", ["issue_comment"]],
      ["codex-reviews", ["issue_comment"]],
      ["opened-issues", ["issues"]],
      ["parent-issues", ["issues", "sub_issues"]],
      ["release-age-exemptions", ["issue_comment"]],
      ["releases", ["release"]],
      ["review-size-labels", ["pull_request"]],
      ["status-commands", ["issue_comment"]],
      ["trim-commands", ["issue_comment"]],
    ]);
  });

  it("keeps nothing of a comment's payload but what a handler reads", () => {
    const { "approval-commands": commands } = createWebhookStepHandlers();

    const delivery = {
      id: "delivery-1",
      name: "issue_comment",
      payload: {
        action: "created",
        comment: {
          body: "@chachamaru-bot approve",
          created_at: "2026-12-23T06:10:00Z",
          html_url: "https://github.com/publira/agents/pull/7#issuecomment-1",
          id: 1,
          user: { id: 2, login: "octocat", type: "User" },
        },
        installation: { id: 42 },
        issue: {
          body: "Private details",
          number: 7,
          pull_request: { url: "https://api.github.com/repos/o/r/pulls/7" },
          title: "Private title",
        },
        repository: {
          description: "Private description",
          name: "agents",
          owner: { login: "publira" },
        },
      },
    };

    const selected = commands?.issue_comment?.select(delivery);

    expect(selected).toStrictEqual({
      id: "delivery-1",
      name: "issue_comment",
      payload: {
        action: "created",
        comment: {
          body: "@chachamaru-bot approve",
          created_at: new Date("2026-12-23T06:10:00Z"),
          html_url: "https://github.com/publira/agents/pull/7#issuecomment-1",
          id: 1,
          user: { login: "octocat", type: "User" },
        },
        installation: { id: 42 },
        issue: { number: 7, pull_request: {} },
        repository: { name: "agents", owner: { login: "publira" } },
      },
    });
    // The handler takes what it selected, as the workflow hands it over.
    expect(selected && commands?.issue_comment?.select(selected)).toStrictEqual(
      selected
    );
  });

  it("keeps neither the description of a pull request nor its earlier one", () => {
    const { "agent-assisted-pull-requests": pullRequests } =
      createWebhookStepHandlers();

    expect(
      pullRequests?.pull_request?.select({
        id: "delivery-1",
        name: "pull_request",
        payload: {
          action: "edited",
          changes: { body: { from: "Private earlier description" } },
          installation: { id: 42 },
          pull_request: { body: "Private description", number: 7 },
          repository: { name: "agents", owner: { login: "publira" } },
        },
      })
    ).toStrictEqual({
      id: "delivery-1",
      name: "pull_request",
      payload: {
        action: "edited",
        changes: { body: {} },
        installation: { id: 42 },
        pull_request: { number: 7 },
        repository: { name: "agents", owner: { login: "publira" } },
      },
    });
  });
});

const unused = () => Promise.reject(new Error("unused"));

describe(createSessionWebhookHandlers, () => {
  it("holds the handlers that start sessions, by event name", () => {
    expect(
      Object.keys(
        createSessionWebhookHandlers({
          isRegenerating: unused,
          startLintFix: unused,
          startRegeneration: unused,
        })
      )
    ).toStrictEqual(["check_suite", "pull_request", "status"]);
  });
});
