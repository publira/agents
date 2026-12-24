import { describe, expect, it } from "vitest";

import { createGitHubClient } from "./client.ts";
import { fakeGitHub } from "./fake-github.ts";
import { ensureIssueCommentReaction } from "./reaction.ts";

const ROUTE = "POST /repos/publira/agents/issues/comments/50/reactions";

const options = {
  commentId: 50,
  content: "eyes",
  owner: "publira",
  repo: "agents",
} as const;

describe(ensureIssueCommentReaction, () => {
  it.each([
    ["adds the reaction", 201, true],
    ["accepts the reaction that is already there", 200, false],
  ])("%s", async (_label, status, created) => {
    const github = fakeGitHub({
      [ROUTE]: Response.json({ content: "eyes", id: 7 }, { status }),
    });

    await expect(
      ensureIssueCommentReaction(
        createGitHubClient({ fetch: github.fetch }),
        options
      )
    ).resolves.toStrictEqual({ created, id: 7 });
    expect(github.routes).toStrictEqual([ROUTE]);
  });

  it("does not try a failed request again", async () => {
    const github = fakeGitHub({
      [ROUTE]: Response.json({ message: "Server Error" }, { status: 502 }),
    });

    await expect(
      ensureIssueCommentReaction(
        createGitHubClient({ fetch: github.fetch }),
        options
      )
    ).rejects.toMatchObject({ status: 502 });
    expect(github.routes).toStrictEqual([ROUTE]);
  });
});
