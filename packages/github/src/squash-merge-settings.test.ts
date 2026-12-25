import { describe, expect, it } from "vitest";

import { createGitHubClient } from "./client.ts";
import { fakeGitHub } from "./fake-github.ts";
import { getSquashMergeSettings } from "./squash-merge-settings.ts";

const location = { owner: "publira", repo: "agents" };

describe(getSquashMergeSettings, () => {
  it("reads what a squash commit takes", async () => {
    const github = fakeGitHub({
      "GET /repos/publira/agents": {
        allow_squash_merge: true,
        squash_merge_commit_message: "PR_BODY",
        squash_merge_commit_title: "PR_TITLE",
      },
    });

    await expect(
      getSquashMergeSettings(
        createGitHubClient({ fetch: github.fetch }),
        location
      )
    ).resolves.toStrictEqual({
      allowed: true,
      message: "PR_BODY",
      title: "PR_TITLE",
    });
  });

  it("leaves out what GitHub does not show", async () => {
    const github = fakeGitHub({ "GET /repos/publira/agents": { id: 1 } });

    await expect(
      getSquashMergeSettings(
        createGitHubClient({ fetch: github.fetch }),
        location
      )
    ).resolves.toStrictEqual({
      allowed: undefined,
      message: undefined,
      title: undefined,
    });
  });
});
