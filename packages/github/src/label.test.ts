import { describe, expect, it } from "vitest";

import { createGitHubClient } from "./client.ts";
import { fakeGitHub } from "./fake-github.ts";
import type { Json } from "./fake-github.ts";
import {
  getLabelAppliedAt,
  getRepositoryLabelState,
  removeIssueLabel,
} from "./label.ts";

const label = "/repos/publira/agents/labels/ai-assisted";
const issueLabel = "/repos/publira/agents/issues/51/labels/ai-assisted";

describe(getRepositoryLabelState, () => {
  it.each([
    ["active", { archived_at: null, name: "ai-assisted" }],
    ["active", { name: "ai-assisted" }],
    ["archived", { archived_at: "2026-10-09T00:00:00Z", name: "ai-assisted" }],
  ])("tells an %s label", async (state, response: Json) => {
    const github = fakeGitHub({ [`GET ${label}`]: response });

    await expect(
      getRepositoryLabelState(createGitHubClient({ fetch: github.fetch }), {
        name: "ai-assisted",
        owner: "publira",
        repo: "agents",
      })
    ).resolves.toBe(state);
  });

  it("tells a label the repository does not define", async () => {
    const github = fakeGitHub({});

    await expect(
      getRepositoryLabelState(createGitHubClient({ fetch: github.fetch }), {
        name: "ai-assisted",
        owner: "publira",
        repo: "agents",
      })
    ).resolves.toBe("missing");
  });
});

describe(removeIssueLabel, () => {
  const options = {
    issueNumber: 51,
    name: "ai-assisted",
    owner: "publira",
    repo: "agents",
  };

  it("takes the label off", async () => {
    const github = fakeGitHub({ [`DELETE ${issueLabel}`]: [] });

    await expect(
      removeIssueLabel(createGitHubClient({ fetch: github.fetch }), options)
    ).resolves.toBeTruthy();
    expect(github.routes).toStrictEqual([`DELETE ${issueLabel}`]);
  });

  it("accepts a label that is already gone", async () => {
    const github = fakeGitHub({});

    await expect(
      removeIssueLabel(createGitHubClient({ fetch: github.fetch }), options)
    ).resolves.toBeFalsy();
  });

  it("passes on any other failure", async () => {
    const github = fakeGitHub({
      [`DELETE ${issueLabel}`]: Response.json(
        { message: "Forbidden" },
        { status: 403 }
      ),
    });

    await expect(
      removeIssueLabel(createGitHubClient({ fetch: github.fetch }), options)
    ).rejects.toMatchObject({ status: 403 });
  });
});

describe(getLabelAppliedAt, () => {
  const events = "/repos/publira/agents/issues/51/events";

  const options = {
    issueNumber: 51,
    name: "waiting-for-release",
    owner: "publira",
    repo: "agents",
  };

  it("reads when the label was last applied", async () => {
    const github = fakeGitHub({
      [`GET ${events}`]: [
        {
          created_at: "2026-12-01T00:00:00Z",
          event: "labeled",
          label: { name: "waiting-for-release" },
        },
        {
          created_at: "2026-12-02T00:00:00Z",
          event: "unlabeled",
          label: { name: "waiting-for-release" },
        },
        {
          created_at: "2026-12-03T00:00:00Z",
          event: "labeled",
          label: { name: "Waiting-For-Release" },
        },
        {
          created_at: "2026-12-04T00:00:00Z",
          event: "labeled",
          label: { name: "bug" },
        },
        { created_at: "2026-12-05T00:00:00Z", event: "closed" },
      ],
    });

    await expect(
      getLabelAppliedAt(createGitHubClient({ fetch: github.fetch }), options)
    ).resolves.toStrictEqual(new Date("2026-12-03T00:00:00Z"));
  });

  it("returns undefined when no event applied the label", async () => {
    const github = fakeGitHub({ [`GET ${events}`]: [] });

    await expect(
      getLabelAppliedAt(createGitHubClient({ fetch: github.fetch }), options)
    ).resolves.toBeUndefined();
  });
});
