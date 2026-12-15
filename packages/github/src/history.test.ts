import { describe, expect, it } from "vitest";

import { createGitHubClient } from "./client.ts";
import { fakeGitHub } from "./fake-github.ts";
import { containsCommit, getBranchCommitAt } from "./history.ts";

const repository = "/repos/publira/agents";

describe(getBranchCommitAt, () => {
  const location = {
    at: new Date("2026-12-14T09:30:00Z"),
    branch: "main",
    owner: "publira",
    repo: "agents",
  };

  it("reads the newest commit on the branch made by the time", async () => {
    const github = fakeGitHub({
      [`GET ${repository}/commits`]: [{ sha: "merged" }],
    });

    await expect(
      getBranchCommitAt(createGitHubClient({ fetch: github.fetch }), location)
    ).resolves.toBe("merged");
    expect(
      Object.fromEntries(github.requests[0]?.url.searchParams ?? [])
    ).toStrictEqual({
      per_page: "1",
      sha: "main",
      until: "2026-12-14T09:30:00.000Z",
    });
  });

  it("returns undefined when the branch had no commit by then", async () => {
    const github = fakeGitHub({ [`GET ${repository}/commits`]: [] });

    await expect(
      getBranchCommitAt(createGitHubClient({ fetch: github.fetch }), location)
    ).resolves.toBeUndefined();
  });
});

describe(containsCommit, () => {
  const location = {
    base: "merged",
    head: "tagged",
    owner: "publira",
    repo: "agents",
  };

  it.each([
    ["ahead", true],
    ["identical", true],
    ["behind", false],
    ["diverged", false],
  ])("reads a comparison that is %s", async (status, contains) => {
    const github = fakeGitHub({
      [`GET ${repository}/compare/merged...tagged`]: { status },
    });

    await expect(
      containsCommit(createGitHubClient({ fetch: github.fetch }), location)
    ).resolves.toBe(contains);
  });
});
