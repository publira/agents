import { describe, expect, it } from "vitest";

import {
  approveOnCodexReview,
  codexReviewApprovalMarker,
  summarizeApproveOnCodexReviewResult,
} from "./approve-on-codex-review.ts";
import { approvalCommandMarker } from "./approve-on-command.ts";
import { CHANGE_REQUEST_MARKER } from "./change-request-grounds.ts";
import {
  BOT,
  dismissedEvent,
  fakeReviewedPullRequest,
  HEAD,
  NEW_HEAD,
} from "./fake-reviewed-pull-request.ts";
import type { FakeReview, FakeThread } from "./fake-reviewed-pull-request.ts";

const DISCLOSURE = "Assisted-by: Claude Code";
const SUMMARY_URL = "https://github.com/publira/agents/pull/70#issuecomment-60";

const MISMATCH =
  "the Assisted-by trailers of its description differ from those of its commits";

const BROKEN_MESSAGE =
  "its title and description would not pass commitlint as the squash commit";

const CODEX = {
  __typename: "Bot",
  databaseId: 199_175_422,
  login: "chatgpt-codex-connector",
};

type CodeReview = Record<string, boolean | string | null>;

/** Codex's summary of a code review, without findings unless told so. */
const summary = (state: CodeReview = {}) => {
  const review = {
    code_review: {
      commit_sha: HEAD,
      has_any_findings: false,
      has_unresolved_findings: false,
      status: "completed",
      ...state,
    },
    security_review: {
      commit_sha: null,
      has_any_findings: null,
      has_unresolved_findings: null,
      status: null,
    },
  };

  return [
    "<!-- codex-pull-request-review-summary -->",
    `<!-- codex-review-state:v1 ${JSON.stringify(review)} -->`,
    "",
    "<details>",
  ].join("\n");
};

const FINDINGS = { has_any_findings: true, has_unresolved_findings: true };

const RUNNING = {
  has_any_findings: null,
  has_unresolved_findings: null,
  status: "running",
};

/** publira/agents#70, which Codex reviewed without findings. */
const fakePullRequest = (initialReviews: Partial<FakeReview>[] = []) => {
  const github = fakeReviewedPullRequest(initialReviews);
  const { octokit } = github;

  const comment = {
    author: CODEX,
    body: summary(),
    editor: { __typename: "Bot", login: "chatgpt-codex-connector" },
    fullDatabaseId: "60",
    lastEditedAt: "2026-12-23T06:16:34Z",
    url: SUMMARY_URL,
  };

  github.comments.push(comment);

  return {
    ...github,
    /** Has Codex edit its summary. */
    report: (state: CodeReview) => {
      comment.body = summary(state);
    },
    run: ({ dryRun = false } = {}) =>
      approveOnCodexReview({
        botLogin: BOT,
        owner: "publira",
        pendingReviewWait: 1,
        pullNumber: 70,
        repo: "agents",
        dryRun,
        octokit,
      }),
    comment,
  };
};

type FakePullRequest = ReturnType<typeof fakePullRequest>;

const push = ({ pull }: FakePullRequest) => {
  pull.sha = NEW_HEAD;
};

const own = codexReviewApprovalMarker(HEAD);

describe(approveOnCodexReview, () => {
  it("approves the head Codex reviewed without findings, and says why", async () => {
    const github = fakePullRequest();

    await expect(github.run()).resolves.toStrictEqual({
      headSha: HEAD,
      outdatedReviews: { minimized: 0 },
      review: { created: true, id: 100 },
      status: "approved",
      summaryId: 60,
      threads: { answered: [], resolved: 0 },
    });
    expect(github.reviews).toStrictEqual([
      {
        body: expect.stringContaining(
          `Approved ${HEAD} because Codex completed its code review of this commit without findings, as it reports in ${SUMMARY_URL}.`
        ),
        commit_id: HEAD,
        id: 100,
        state: "APPROVED",
        user: { login: BOT },
      },
    ]);
    expect(github.reviews[0]?.body.startsWith(own)).toBeTruthy();
  });

  it.each([
    ["findings", FINDINGS, "Codex reports findings on the head"],
    [
      "a review that is running",
      RUNNING,
      `Codex's code review of the head is not completed: "running"`,
    ],
    [
      "a review of another commit",
      { commit_sha: NEW_HEAD },
      "Codex's latest code review is of c0ffee0, not of the head",
    ],
  ])("does not approve on %s", async (_label, state, reason) => {
    const github = fakePullRequest();
    github.report(state);

    await expect(github.run()).resolves.toStrictEqual({
      reason,
      headSha: HEAD,
      status: "skipped",
    });
    expect(github.writes).toStrictEqual([]);
  });

  it.each([
    [
      "a copy of the summary by a user",
      { author: { __typename: "User", login: "ykzts" } },
      "Codex posted no review summary",
    ],
    [
      "a summary someone else edited",
      { editor: { __typename: "User", login: "ykzts" } },
      "ykzts edited Codex's review summary",
    ],
    [
      "a summary edited by an account deleted since",
      { editor: null },
      "ghost edited Codex's review summary",
    ],
  ])("does not approve on %s", async (_label, change, reason) => {
    const github = fakePullRequest();
    Object.assign(github.comment, change);

    await expect(github.run()).resolves.toMatchObject({
      reason,
      status: "skipped",
    });
    expect(github.writes).toStrictEqual([]);
  });

  it.each([
    ["a draft", { draft: true }, "it is a draft"],
    ["a closed pull request", { state: "closed" }, "it is not open"],
    [
      "a pull request of its own",
      { author: BOT },
      "the bot opened it, and GitHub refuses an approval by the author",
    ],
    [
      "undisclosed agents",
      { messages: [`feat: x\n\n${DISCLOSURE}`] },
      MISMATCH,
    ],
    [
      "a title that breaks a rule of commitlint",
      { title: "Add a check" },
      BROKEN_MESSAGE,
    ],
  ])("refuses %s", async (_label, pull, reason) => {
    const github = fakePullRequest();
    Object.assign(github.pull, pull);

    await expect(github.run()).resolves.toStrictEqual({
      reason,
      headSha: HEAD,
      status: "skipped",
    });
    expect(github.writes).toStrictEqual([]);
  });

  it("approves once the disclosures are corrected and its request dismissed", async () => {
    const github = fakePullRequest([
      { body: CHANGE_REQUEST_MARKER, state: "CHANGES_REQUESTED" },
    ]);

    github.pull.messages = [`feat: x\n\n${DISCLOSURE}`];

    await expect(github.run()).resolves.toMatchObject({
      reason: "the bot's request for changes is outstanding",
      status: "skipped",
    });

    github.pull.body = `Text.\n\n${DISCLOSURE}`;
    Object.assign(github.reviews[0] ?? {}, { state: "DISMISSED" });

    await expect(github.run()).resolves.toMatchObject({ status: "approved" });
    expect(github.states()).toStrictEqual(["DISMISSED", "APPROVED"]);
  });

  it("approves a Renovate pull request whose description lacks its agents", async () => {
    const github = fakePullRequest();
    github.pull.author = "renovate[bot]";
    github.pull.messages = [`chore(deps): x\n\n${DISCLOSURE}`];

    await expect(github.run()).resolves.toMatchObject({ status: "approved" });
  });

  it("refuses while the pull request leaves a file that configures the bot invalid", async () => {
    const github = fakePullRequest();
    github.pull.files = { ".chachamaru/review-size.yml": "weights: 1" };

    await expect(github.run()).resolves.toMatchObject({
      reason: "it leaves .chachamaru/review-size.yml invalid",
      status: "skipped",
    });
    expect(github.writes).toStrictEqual([]);
  });

  it("approves again after a request for changes took the approval's place", async () => {
    const github = fakePullRequest();
    await github.run();
    github.reviews.push({
      body: CHANGE_REQUEST_MARKER,
      commit_id: HEAD,
      id: 101,
      state: "DISMISSED",
      user: { login: BOT },
    });

    await expect(github.run()).resolves.toMatchObject({
      review: { created: true, id: 102 },
      status: "approved",
    });
  });

  it("submits one approval on repeated and concurrent events", async () => {
    const github = fakePullRequest();
    const results = await Promise.all([github.run(), github.run()]);

    expect(results.map(({ status }) => status)).toStrictEqual([
      "approved",
      "approved",
    ]);
    expect(github.states()).toStrictEqual(["APPROVED"]);

    const writes = [...github.writes];

    await expect(github.run()).resolves.toStrictEqual({
      headSha: HEAD,
      reviewId: 100,
      status: "already-approved",
    });
    expect(github.writes).toStrictEqual(writes);
  });

  it.each([
    ["on a command", approvalCommandMarker(50)],
    ["as an equivalent update", "Approved as the same update."],
  ])(
    "leaves a head it approved %s, whatever Codex reports later",
    async (_label, body) => {
      const github = fakePullRequest([{ body }]);

      await expect(github.run()).resolves.toMatchObject({
        reviewId: 1,
        status: "already-approved",
      });

      github.report(FINDINGS);

      await expect(github.run()).resolves.toMatchObject({ status: "skipped" });
      expect(github.states()).toStrictEqual(["APPROVED"]);
      expect(github.writes).toStrictEqual([]);
    }
  );

  it("takes back only its own approval when Codex reports findings on the same head", async () => {
    const github = fakePullRequest([
      { body: own },
      { body: approvalCommandMarker(50) },
      { state: "APPROVED", user: { login: "yykamei" } },
    ]);

    github.report(FINDINGS);

    await expect(github.run()).resolves.toStrictEqual({
      headSha: HEAD,
      reason: "Codex reports findings on the head",
      status: "skipped",
      withdrawn: {
        reason: "Codex reports findings on the head",
        reviews: [1],
      },
    });
    expect(github.states()).toStrictEqual([
      "DISMISSED",
      "APPROVED",
      "APPROVED",
    ]);
    expect(github.dismissals).toStrictEqual([
      `Chachamaru takes back its approval of ${HEAD}: Codex reports findings on the head.`,
    ]);
  });

  it("approves the head again when Codex's next review of it is clean", async () => {
    const github = fakePullRequest();
    await github.run();
    github.report(FINDINGS);
    await github.run();
    github.report({});

    await expect(github.run()).resolves.toMatchObject({
      review: { created: true, id: 101 },
      status: "approved",
    });
    expect(github.states()).toStrictEqual(["DISMISSED", "APPROVED"]);
  });

  it.each([
    ["is reviewing the head once more", summary(RUNNING)],
    ["changed the format", summary().replace("state:v1", "state:v2")],
  ])("keeps its approval while Codex %s", async (_label, body) => {
    const github = fakePullRequest([{ body: own }]);
    github.comment.body = body;

    await expect(github.run()).resolves.toMatchObject({ status: "skipped" });
    expect(github.states()).toStrictEqual(["APPROVED"]);
  });

  it("takes back its approval of an earlier head, and waits for Codex to review the new one", async () => {
    const github = fakePullRequest([{ body: own }]);
    push(github);

    await expect(github.run()).resolves.toMatchObject({
      headSha: NEW_HEAD,
      reason: "Codex's latest code review is of 4658aaa, not of the head",
      status: "skipped",
      withdrawn: {
        reason: "the head moved to c0ffee0 meanwhile",
        reviews: [1],
      },
    });

    github.report({ commit_sha: NEW_HEAD });

    await expect(github.run()).resolves.toMatchObject({
      headSha: NEW_HEAD,
      status: "approved",
    });
    expect(
      github.reviews.map(({ commit_id: commit, state }) => [commit, state])
    ).toStrictEqual([
      [HEAD, "DISMISSED"],
      [NEW_HEAD, "APPROVED"],
    ]);
  });

  it.each([
    ["a maintainer", [dismissedEvent(1, "ykzts")]],
    ["an account deleted since", [dismissedEvent(1, null)]],
    ["someone GitHub does not name", []],
  ])(
    "does not bring back an approval %s dismissed",
    async (_label, dismissals) => {
      for (const body of [own, approvalCommandMarker(50), "Approved."]) {
        const github = fakePullRequest([{ state: "DISMISSED", body }]);
        github.events.push(...dismissals);

        // oxlint-disable-next-line no-await-in-loop -- one pull request each
        await expect(github.run()).resolves.toStrictEqual({
          headSha: HEAD,
          reason: "someone dismissed the bot's approval of the head",
          status: "skipped",
        });
        expect(github.writes).toStrictEqual([]);
      }
    }
  );

  it("approves a new head after a maintainer dismissed its approval of another", async () => {
    const github = fakePullRequest([{ body: own, state: "DISMISSED" }]);
    github.events.push(dismissedEvent(1, "ykzts"));
    push(github);
    github.report({ commit_sha: NEW_HEAD });

    await expect(github.run()).resolves.toMatchObject({ status: "approved" });
  });

  it.each<[string, (github: FakePullRequest) => void, string]>([
    ["the head moves", push, "the head moved to c0ffee0 meanwhile"],
    [
      "Codex reports findings",
      ({ report }) => report(FINDINGS),
      "Codex reports findings on the head",
    ],
    [
      "the disclosures stop matching",
      ({ pull }) => {
        pull.messages = [`feat: x\n\n${DISCLOSURE}`];
      },
      MISMATCH,
    ],
    [
      "the title stops passing commitlint",
      ({ pull }) => {
        pull.title = "Add a check";
      },
      BROKEN_MESSAGE,
    ],
  ])(
    "submits nothing when %s before the submission, and takes the approval back after it",
    async (_label, change, reason) => {
      const before = fakePullRequest();
      before.after.set("POST /reviews", () => change(before));

      await expect(before.run()).resolves.toStrictEqual({
        reason,
        headSha: HEAD,
        status: "skipped",
      });
      expect(before.reviews).toStrictEqual([]);

      const later = fakePullRequest();
      later.after.set("POST /reviews/100/events", () => change(later));

      await expect(later.run()).resolves.toStrictEqual({
        reason,
        headSha: HEAD,
        review: { created: true, id: 100 },
        status: "withdrawn",
        summaryId: 60,
      });
      expect(later.states()).toStrictEqual(["DISMISSED"]);
    }
  );

  it("minimizes its dismissed approvals once it approves a new head", async () => {
    const github = fakePullRequest([
      { body: approvalCommandMarker(50), state: "DISMISSED" },
      // The run itself takes this one back.
      { body: own },
      { body: "Approved as the same update.", state: "DISMISSED" },
      { body: CHANGE_REQUEST_MARKER, state: "DISMISSED" },
      { state: "DISMISSED", user: { login: "yykamei" } },
      { body: "Approved as the same update." },
    ]);

    push(github);
    github.report({ commit_sha: NEW_HEAD });

    await expect(github.run()).resolves.toMatchObject({
      outdatedReviews: { minimized: 3 },
      status: "approved",
    });
    expect(github.minimized).toStrictEqual(["1", "2", "3"]);
  });

  it("keeps the approval when minimizing the dismissed ones fails", async () => {
    const github = fakePullRequest([{ body: own }]);
    push(github);
    github.report({ commit_sha: NEW_HEAD });
    github.minimizing.status = 403;

    await expect(github.run()).resolves.toMatchObject({
      outdatedReviews: { error: expect.any(String), status: 403 },
      status: "approved",
    });
    expect(github.states()).toStrictEqual(["DISMISSED", "APPROVED"]);
  });

  it("minimizes nothing when it does not approve or its approval does not stand", async () => {
    const dismissed = {
      body: own,
      commit_id: NEW_HEAD,
      state: "DISMISSED",
    };

    const skipped = fakePullRequest([dismissed]);
    skipped.report(FINDINGS);

    await expect(skipped.run()).resolves.toMatchObject({ status: "skipped" });

    const withdrawn = fakePullRequest([dismissed]);
    withdrawn.after.set("POST /reviews/101/events", () => {
      withdrawn.report(FINDINGS);
    });

    await expect(withdrawn.run()).resolves.toMatchObject({
      status: "withdrawn",
    });
    expect([...skipped.minimized, ...withdrawn.minimized]).toStrictEqual([]);
  });

  it("does not bring back an approval someone dismissed once it is minimized", async () => {
    const github = fakePullRequest([{ body: own, state: "DISMISSED" }]);
    github.events.push(dismissedEvent(1, "ykzts"));
    push(github);
    github.report({ commit_sha: NEW_HEAD });
    await github.run();

    expect(github.minimized).toStrictEqual(["1"]);

    // The branch goes back to the first head.
    github.pull.sha = HEAD;
    github.report({});

    await expect(github.run()).resolves.toMatchObject({
      reason: "someone dismissed the bot's approval of the head",
      status: "skipped",
    });
  });

  it("submits nothing when a command approves the head meanwhile", async () => {
    const github = fakePullRequest();
    github.after.set("POST /reviews", () => {
      github.reviews.push({
        body: approvalCommandMarker(50),
        commit_id: HEAD,
        id: 99,
        state: "APPROVED",
        user: { login: BOT },
      });
    });

    await expect(github.run()).resolves.toMatchObject({
      reason: "the bot approved the head on other grounds meanwhile",
      status: "skipped",
    });
    expect(github.states()).toStrictEqual(["APPROVED"]);
  });

  it("takes back an outdated approval in the next run when it failed to before", async () => {
    const github = fakePullRequest();
    github.after.set("POST /reviews/100/events", () => push(github));
    github.dismissing.status = 500;

    await expect(github.run()).rejects.toMatchObject({ status: 500 });
    expect(github.states()).toStrictEqual(["APPROVED"]);

    github.dismissing.status = 200;

    await expect(github.run()).resolves.toMatchObject({
      withdrawn: { reviews: [100] },
    });
    expect(github.states()).toStrictEqual(["DISMISSED"]);
  });

  it("leaves the approval of a merged pull request", async () => {
    const github = fakePullRequest([{ body: own }]);
    github.pull.state = "closed";
    github.report(FINDINGS);

    await expect(github.run()).resolves.toMatchObject({ status: "skipped" });
    expect(github.writes).toStrictEqual([]);
  });

  it("writes nothing in a dry run", async () => {
    const github = fakePullRequest([
      { body: own, commit_id: NEW_HEAD, state: "DISMISSED" },
    ]);

    await expect(github.run({ dryRun: true })).resolves.toStrictEqual({
      headSha: HEAD,
      status: "would-approve",
      summaryId: 60,
      threads: { answered: [] },
    });

    const withdrawing = fakePullRequest([{ body: own }]);
    withdrawing.report(FINDINGS);

    await expect(withdrawing.run({ dryRun: true })).resolves.toMatchObject({
      status: "skipped",
      withdrawn: { reviews: [1] },
    });
    expect([...github.writes, ...withdrawing.writes]).toStrictEqual([]);
    expect(github.minimized).toStrictEqual([]);
  });
});

const person = (login: string) => ({ __typename: "User", login });
const YKZTS = person("ykzts");

const fakeThreads = (threads: Record<string, FakeThread["authors"]>) => {
  const github = fakePullRequest();
  github.threads.push(
    ...Object.entries(threads).map(([id, authors]) => ({
      isResolved: false,
      authors,
      id,
    }))
  );

  return {
    ...github,
    resolved: () =>
      github.threads.flatMap(({ id, isResolved }) => (isResolved ? id : [])),
  };
};

const url = (id: string) => expect.stringMatching(new RegExp(`#${id}$`, "u"));

describe("Codex's answered review threads", () => {
  it("resolves those the author or a maintainer replied to, and no others", async () => {
    const github = fakeThreads({
      answered: [CODEX, YKZTS],
      "answered-by-codex": [CODEX, YKZTS, CODEX],
      "answered-by-maintainer": [CODEX, person("yykamei")],
      "answered-by-outsider": [CODEX, person("outsider")],
      "answered-by-unknown": [CODEX, person("unknown")],
      "by-maintainer": [person("yykamei"), YKZTS],
      unanswered: [CODEX],
    });

    github.permissions.set("yykamei", "write").set("outsider", "read");

    await expect(github.run()).resolves.toMatchObject({
      status: "approved",
      threads: {
        answered: [url("answered"), url("answered-by-maintainer")],
        resolved: 2,
      },
    });
    expect(github.resolved()).toStrictEqual([
      "answered",
      "answered-by-maintainer",
    ]);
  });

  it.each<[string, (github: FakePullRequest) => void]>([
    ["skips the approval", ({ report }) => report(FINDINGS)],
    [
      "approved the head before",
      ({ reviews }) =>
        reviews.push({
          body: own,
          commit_id: HEAD,
          id: 1,
          state: "APPROVED",
          user: { login: BOT },
        }),
    ],
    [
      "takes the approval back",
      (github) =>
        github.after.set("POST /reviews/100/events", () => push(github)),
    ],
  ])("resolves nothing when it %s", async (_label, change) => {
    const github = fakeThreads({ answered: [CODEX, YKZTS] });
    change(github);

    const result = await github.run();

    expect(result.status).not.toBe("approved");
    expect(result).not.toHaveProperty("threads");
    expect(github.resolved()).toStrictEqual([]);
  });

  it("keeps the approval when GitHub refuses to resolve one, and tries again on the next", async () => {
    const github = fakeThreads({
      first: [CODEX, YKZTS],
      second: [CODEX, YKZTS],
    });

    github.unresolvable.add("second");

    const result = await github.run();

    expect(result).toMatchObject({
      status: "approved",
      threads: {
        answered: [url("first"), url("second")],
        failure: {
          error: expect.stringContaining(
            "Resource not accessible by integration"
          ),
        },
        resolved: 1,
      },
    });
    expect(github.states()).toStrictEqual(["APPROVED"]);
    expect(github.resolved()).toStrictEqual(["first"]);

    github.unresolvable.clear();
    push(github);
    github.report({ commit_sha: NEW_HEAD });

    await expect(github.run()).resolves.toMatchObject({
      status: "approved",
      threads: { answered: [url("second")], resolved: 1 },
    });
    expect(github.resolved()).toStrictEqual(["first", "second"]);
  });

  it("minimizes the dismissed approvals even when a thread stays open", async () => {
    const github = fakeThreads({ answered: [CODEX, YKZTS] });
    github.unresolvable.add("answered");
    github.reviews.push({
      body: own,
      commit_id: NEW_HEAD,
      id: 1,
      state: "DISMISSED",
      user: { login: BOT },
    });

    await expect(github.run()).resolves.toMatchObject({
      outdatedReviews: { minimized: 1 },
      status: "approved",
      threads: { failure: { error: expect.any(String) }, resolved: 0 },
    });
    expect(github.minimized).toStrictEqual(["1"]);
  });

  it("keeps the approval when a replier's permission cannot be read", async () => {
    const github = fakeThreads({ answered: [CODEX, YKZTS] });
    github.pull.author = "someone";
    github.access.status = 500;

    await expect(github.run()).resolves.toMatchObject({
      status: "approved",
      threads: { failure: { status: 500 } },
    });
    expect(github.states()).toStrictEqual(["APPROVED"]);
    expect(github.resolved()).toStrictEqual([]);
  });

  it("only names them in a dry run", async () => {
    const github = fakeThreads({
      answered: [CODEX, YKZTS],
      unanswered: [CODEX],
    });

    await expect(github.run({ dryRun: true })).resolves.toStrictEqual({
      headSha: HEAD,
      status: "would-approve",
      summaryId: 60,
      threads: { answered: [url("answered")] },
    });
    expect(github.resolved()).toStrictEqual([]);
  });
});

describe(summarizeApproveOnCodexReviewResult, () => {
  it("names the head, the decision, the summary, and the reviews", () => {
    expect(
      summarizeApproveOnCodexReviewResult({
        headSha: HEAD,
        review: { created: true, id: 100 },
        status: "approved",
        summaryId: 60,
        threads: {
          answered: ["https://github.com/a", "https://github.com/b"],
          failure: { error: "Forbidden", status: 403 },
          resolved: 1,
        },
        withdrawn: { reason: "the head moved", reviews: [90] },
      })
    ).toStrictEqual({
      answeredThreads: ["https://github.com/a", "https://github.com/b"],
      codexSummary: 60,
      headSha: HEAD,
      minimizeError: undefined,
      minimizeErrorStatus: undefined,
      minimizedReviews: undefined,
      modelInvoked: false,
      reason: undefined,
      resolveError: "Forbidden",
      resolveErrorStatus: 403,
      resolvedThreads: 1,
      review: 100,
      reviewCreated: true,
      status: "approved",
      withdrawReason: "the head moved",
      withdrawnReviews: ["90"],
    });
    expect(
      summarizeApproveOnCodexReviewResult({
        headSha: HEAD,
        reviewId: 1,
        status: "already-approved",
      })
    ).toMatchObject({ review: 1, reviewCreated: false });
  });

  it("tells how many reviews it minimized, or why it could not", () => {
    const approved = {
      headSha: HEAD,
      review: { created: true, id: 100 },
      status: "approved",
      summaryId: 60,
    } as const;

    expect(
      summarizeApproveOnCodexReviewResult({
        ...approved,
        outdatedReviews: { minimized: 2 },
      })
    ).toMatchObject({ minimizeError: undefined, minimizedReviews: 2 });
    expect(
      summarizeApproveOnCodexReviewResult({
        ...approved,
        outdatedReviews: { error: "Forbidden", status: 403 },
      })
    ).toMatchObject({
      minimizeError: "Forbidden",
      minimizeErrorStatus: 403,
      minimizedReviews: undefined,
    });
  });
});
