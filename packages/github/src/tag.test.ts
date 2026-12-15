import { describe, expect, it } from "vitest";

import { createGitHubClient } from "./client.ts";
import { fakeGitHub } from "./fake-github.ts";
import { getTagCommitSha } from "./tag.ts";

const repository = "/repos/publira/agents";
const location = { owner: "publira", repo: "agents", tag: "v1.2.0" };

describe(getTagCommitSha, () => {
  it("reads the commit of a lightweight tag", async () => {
    const github = fakeGitHub({
      [`GET ${repository}/git/ref/tags/v1.2.0`]: {
        object: { sha: "commit-sha", type: "commit" },
      },
    });

    await expect(
      getTagCommitSha(createGitHubClient({ fetch: github.fetch }), location)
    ).resolves.toBe("commit-sha");
  });

  it("follows an annotated tag to its commit", async () => {
    const github = fakeGitHub({
      [`GET ${repository}/git/ref/tags/v1.2.0`]: {
        object: { sha: "tag-sha", type: "tag" },
      },
      [`GET ${repository}/git/tags/tag-sha`]: {
        object: { sha: "commit-sha", type: "commit" },
      },
    });

    await expect(
      getTagCommitSha(createGitHubClient({ fetch: github.fetch }), location)
    ).resolves.toBe("commit-sha");
    expect(github.routes).toStrictEqual([
      `GET ${repository}/git/ref/tags/v1.2.0`,
      `GET ${repository}/git/tags/tag-sha`,
    ]);
  });

  it("refuses a tag that does not point to a commit", async () => {
    const github = fakeGitHub({
      [`GET ${repository}/git/ref/tags/v1.2.0`]: {
        object: { sha: "tree-sha", type: "tree" },
      },
    });

    await expect(
      getTagCommitSha(createGitHubClient({ fetch: github.fetch }), location)
    ).rejects.toThrow("to point to a commit, got a tree");
  });

  it("passes on a tag that does not exist", async () => {
    const github = fakeGitHub({});

    await expect(
      getTagCommitSha(createGitHubClient({ fetch: github.fetch }), location)
    ).rejects.toMatchObject({ status: 404 });
  });
});
