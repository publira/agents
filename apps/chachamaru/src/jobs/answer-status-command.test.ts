import { describe, expect, it, vi } from "vitest";

import {
  answerStatusCommand,
  summarizeAnswerStatusCommandResult,
} from "./answer-status-command.ts";
import { codexReviewApprovalMarker } from "./approve-on-codex-review.ts";
import { approvalCommandMarker } from "./approve-on-command.ts";
import { CHANGE_REQUEST_MARKER } from "./change-request-grounds.ts";
import {
  BOT,
  fakeReviewedPullRequest,
  HEAD,
  NEW_HEAD,
} from "./fake-reviewed-pull-request.ts";
import type { FakeReview } from "./fake-reviewed-pull-request.ts";
import type { AcknowledgeCommand } from "./receive-command.ts";

const COMMAND = "@chachamaru-bot status";
const POST = "POST /repos/publira/agents/issues/70/comments";

const setup = (initialReviews: Partial<FakeReview>[] = []) => {
  const github = fakeReviewedPullRequest(initialReviews);
  const acknowledge = vi.fn<AcknowledgeCommand>(() => Promise.resolve());

  return {
    ...github,
    acknowledge,
    /** What the one comment of the bot says. */
    answer: () => github.posted.map(({ body }) => body).join("\n\n"),
    run: ({
      body = COMMAND,
      type = "User",
      dryRun = false,
      renovateAutoMerge = false,
    } = {}) =>
      answerStatusCommand({
        botLogin: BOT,
        comment: {
          author: { login: "ykzts", type },
          createdAt: new Date("2026-12-23T06:10:00Z"),
          id: 50,
          url: "https://github.com/publira/agents/pull/70#issuecomment-50",
          body,
        },
        now: () => new Date("2026-12-23T06:10:05Z"),
        octokit: github.octokit,
        owner: "publira",
        pullNumber: 70,
        repo: "agents",
        acknowledge,
        dryRun,
        renovateAutoMerge,
      }),
  };
};

describe(answerStatusCommand, () => {
  it("answers in one comment and writes nothing else", async () => {
    const github = setup();

    await expect(github.run()).resolves.toStrictEqual({
      comment: { created: true, id: 200 },
      headSha: HEAD,
      status: "answered",
    });
    expect(github.acknowledge).toHaveBeenCalledOnce();
    expect(github.writes).toStrictEqual([POST]);
    expect(github.answer()).toContain(
      "`the default branch has no .chachamaru/review-size.yml`"
    );
    expect(github.answer()).not.toContain("Renovate");
  });

  it("updates its comment when the command is given again", async () => {
    const github = setup();

    await github.run();
    github.pull.sha = NEW_HEAD;

    await expect(github.run()).resolves.toStrictEqual({
      comment: { created: false, id: 200 },
      headSha: NEW_HEAD,
      status: "answered",
    });
    expect(github.posted).toHaveLength(1);
    expect(github.answer()).toContain(`What Chachamaru makes of ${NEW_HEAD}`);
    expect(github.answer()).not.toContain(HEAD);
  });

  it("names the condition that a Renovate pull request fails", async () => {
    const github = setup();
    github.pull.author = "renovate[bot]";

    await github.run({ renovateAutoMerge: true });

    expect(github.writes).toStrictEqual([POST]);
    expect(github.answer()).toContain(
      "`skipped`. The condition `metadata` does not hold: `the body carries no update metadata`."
    );
    expect(github.answer()).toContain(
      "`declined`. `the bot's approval of 4658aaa does not stand`."
    );
  });

  it("does not quote the metadata of a Renovate pull request", async () => {
    const github = setup();
    const metadata = Buffer.from('{"secret-key":"x"}').toString("base64");
    github.pull.author = "renovate[bot]";
    github.pull.body = `<!-- publira-renovate-update ${metadata} -->`;

    await github.run();

    expect(github.answer()).toContain(
      "The condition `metadata` does not hold: `update metadata does not parse`."
    );
    expect(github.answer()).not.toContain("secret-key");
  });

  it("tells that the bot leaves a head whose approval was dismissed", async () => {
    const github = setup([{ state: "DISMISSED" }]);
    github.pull.author = "renovate[bot]";

    await github.run();

    expect(github.answer()).toContain(
      "`already-reviewed`. The bot's approval of this head on a precedent was dismissed"
    );
    expect(github.answer()).toContain("none of this head stands");
    expect(github.answer()).toContain("`disabled`.");
  });

  it("tells what the request for changes is for, and quotes neither the title nor a file", async () => {
    const github = setup([
      { body: CHANGE_REQUEST_MARKER, state: "CHANGES_REQUESTED" },
    ]);

    github.pull.messages = ["feat: x\n\nAssisted-by: Claude Code"];
    github.pull.title = "Secret title";
    github.pull.files = {
      ".chachamaru/review-size.yml": "secret-word: [",
    };

    await github.run();

    expect(github.writes).toStrictEqual([POST]);
    expect(github.answer()).toMatch(
      /The bot's request for changes stands\.\n {2}- Agent disclosures: `Assisted-by trailers: 1 missing`\.\n {2}- The squash commit's message: `squash commit: [a-z, -]+`\./u
    );
    expect(github.answer()).toContain(
      "`it leaves .chachamaru/review-size.yml invalid`"
    );
    expect(github.answer()).not.toMatch(/secret/iu);
  });

  it("scores the review size of a pull request that has a label", async () => {
    const github = setup();
    github.defaultBranch[".chachamaru/review-size.yml"] = "weights: []";
    github.pull.files = { "src/x.ts": "a\nb\nc" };
    github.pull.labels = ["size/m"];

    await github.run();

    expect(github.writes).toStrictEqual([POST]);
    expect(github.answer()).toContain(
      "`left`. The changes score 3, which is `size/xs`. `it is already labelled size/m`."
    );
  });

  it.each([
    ["a precedent", ""],
    ["a maintainer's command", approvalCommandMarker(49)],
    ["Codex's code review", codexReviewApprovalMarker(HEAD)],
  ])("names %s as the ground of the approval", async (ground, body) => {
    const github = setup([{ body }]);

    await github.run();

    expect(github.answer()).toContain(`of this head stands, on ${ground}.`);
  });

  it("does not take an approval of an earlier head for one of this", async () => {
    const github = setup([{ commit_id: NEW_HEAD }]);

    await github.run();

    expect(github.answer()).toContain("none of this head stands");
  });

  it("evaluates anew when the head moves meanwhile", async () => {
    const github = setup();

    github.after.set("GET /reviews", () => {
      github.pull.sha = NEW_HEAD;
    });

    await expect(github.run()).resolves.toMatchObject({ headSha: NEW_HEAD });
    expect(github.writes).toStrictEqual([POST]);
  });

  it("only returns the answer in a dry run", async () => {
    const github = setup();
    const result = await github.run({ dryRun: true });

    expect(result).toStrictEqual({
      answer: expect.stringContaining(`What Chachamaru makes of ${HEAD}`),
      headSha: HEAD,
      status: "would-answer",
    });
    expect(github.writes).toStrictEqual([]);
  });

  it.each([
    ["a bot's comment", { type: "Bot" }, "the comment is not by a person"],
    [
      "another command",
      { body: "@chachamaru-bot approve" },
      "the comment is not the command",
    ],
  ])("ignores %s", async (_label, comment, reason) => {
    const github = setup();

    await expect(github.run(comment)).resolves.toStrictEqual({
      reason,
      status: "skipped",
    });
    expect(github.acknowledge).not.toHaveBeenCalled();
    expect(github.writes).toStrictEqual([]);
  });

  it("ignores someone who cannot write to the repository", async () => {
    const github = setup();
    github.access.permission = "read";

    await expect(github.run()).resolves.toStrictEqual({
      reason: "the author cannot write to the repository",
      status: "skipped",
    });
    expect(github.acknowledge).not.toHaveBeenCalled();
    expect(github.writes).toStrictEqual([]);
  });
});

describe(summarizeAnswerStatusCommandResult, () => {
  it("logs the comment, and the answer of a dry run", () => {
    expect(
      summarizeAnswerStatusCommandResult({
        comment: { created: false, id: 200 },
        headSha: HEAD,
        status: "answered",
      })
    ).toStrictEqual({
      answer: undefined,
      comment: 200,
      commentCreated: false,
      headSha: HEAD,
      modelInvoked: false,
      reason: undefined,
      status: "answered",
    });
    expect(
      summarizeAnswerStatusCommandResult({
        answer: "Text.",
        headSha: HEAD,
        status: "would-answer",
      })
    ).toMatchObject({ answer: "Text.", status: "would-answer" });
  });
});
