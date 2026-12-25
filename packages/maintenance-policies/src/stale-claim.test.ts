import { describe, expect, it } from "vitest";

import {
  evaluateStaleClaim,
  isIssueClaimed,
  isLongUnchanged,
  staleClaimAskedComment,
  staleClaimReleasedComment,
} from "./stale-claim.ts";
import type {
  ClaimedIssue,
  ClaimTimelineEntry,
  StaleClaimInput,
} from "./stale-claim.ts";

const BOT = "chachamaru-bot[bot]";
const CLAIMED_AT = new Date("2026-12-01T09:00:00Z");
const ASKED_AT = new Date("2026-12-08T10:00:00Z");
const RELEASE_ON = "2026-12-15";
const RELEASE_RUN = new Date("2026-12-15T01:00:00Z");

const claimed: ClaimedIssue = {
  assignees: ["octocat"],
  state: "open",
  status: "In progress",
  subIssues: 0,
  updatedAt: CLAIMED_AT,
};

const assigned: ClaimTimelineEntry = { at: CLAIMED_AT, event: "assigned" };

const commentBy = (
  author: string,
  body: string,
  at: Date,
  id = 1
): ClaimTimelineEntry => ({
  comment: { author, body, id },
  event: "commented",
  at,
});

const askedBody = (activityAt = CLAIMED_AT, releaseOn = RELEASE_ON) =>
  staleClaimAskedComment({
    assignees: ["octocat"],
    idleDays: 7,
    activityAt,
    releaseOn,
  });

const asked = commentBy(BOT, askedBody(), ASKED_AT);

const evaluate = ({
  issue,
  ...input
}: Partial<Omit<StaleClaimInput, "issue">> & {
  issue?: Partial<ClaimedIssue>;
} = {}) =>
  evaluateStaleClaim({
    author: BOT,
    hasClosingPullRequest: false,
    now: ASKED_AT,
    timeline: [assigned],
    ...input,
    issue: { ...claimed, ...issue },
  });

/** Evaluates the issue on the day the bot named, after it asked. */
const evaluateAsked = (
  entries: readonly ClaimTimelineEntry[] = [],
  issue: Partial<ClaimedIssue> = {}
) =>
  evaluate({
    issue: { updatedAt: ASKED_AT, ...issue },
    now: RELEASE_RUN,
    timeline: [assigned, asked, ...entries],
  });

describe(evaluateStaleClaim, () => {
  it("asks about a claim without activity for 7 days", () => {
    expect(evaluate()).toStrictEqual({
      action: "ask",
      activityAt: CLAIMED_AT,
      idleDays: 7,
      releaseOn: RELEASE_ON,
    });
  });

  it("leaves a claim that was active within 7 days", () => {
    expect(evaluate({ now: new Date("2026-12-08T08:59:59Z") })).toMatchObject({
      action: "leave",
      idleDays: 6,
    });
  });

  it.each<[string, Partial<ClaimedIssue>]>([
    ["it is closed", { state: "closed" }],
    ["nobody is assigned", { assignees: [] }],
    ["it has no status", { status: undefined }],
    ["its status is In review", { status: "In review" }],
    ["its status follows its sub-issues", { subIssues: 1 }],
  ])("leaves an issue when %s", (reason, issue) => {
    expect(evaluate({ issue })).toMatchObject({ action: "leave", reason });
    expect(evaluateAsked([], issue)).toMatchObject({ action: "leave", reason });
    expect(isIssueClaimed({ ...claimed, ...issue })).toBeFalsy();
  });

  it("leaves an issue that an open pull request closes", () => {
    expect(evaluate({ hasClosingPullRequest: true })).toMatchObject({
      action: "leave",
      reason: "an open pull request closes it",
    });
  });

  it("counts a pull request that refers to the issue as activity", () => {
    expect(
      evaluate({
        timeline: [
          {
            at: CLAIMED_AT,
            event: "cross-referenced",
            pullRequestUpdatedAt: new Date("2026-12-07T00:00:00Z"),
          },
        ],
      })
    ).toMatchObject({ action: "leave", idleDays: 1 });
  });

  it("counts an update that the timeline does not explain, as of a status", () => {
    expect(
      evaluate({ issue: { updatedAt: new Date("2026-12-07T00:00:00Z") } })
    ).toMatchObject({ action: "leave", idleDays: 1 });
  });

  it("releases the issue on the day it named", () => {
    expect(evaluateAsked()).toStrictEqual({
      action: "release",
      activityAt: CLAIMED_AT,
      idleDays: 13,
      request: {
        activityAt: CLAIMED_AT,
        commentId: 1,
        releaseOn: RELEASE_ON,
      },
    });
  });

  it("waits until that day", () => {
    expect(
      evaluate({
        issue: { updatedAt: ASKED_AT },
        now: new Date("2026-12-14T23:59:59Z"),
        timeline: [assigned, asked],
      })
    ).toMatchObject({
      action: "leave",
      reason: `its assignees have until ${RELEASE_ON} to answer`,
    });
  });

  it("ignores what its own comment leaves in the timeline", () => {
    const at = new Date(ASKED_AT.getTime() + 1000);

    expect(
      evaluateAsked(
        [
          { event: "mentioned", at },
          { event: "subscribed", at },
        ],
        { updatedAt: at }
      )
    ).toMatchObject({ action: "release" });
  });

  it("releases an issue whose status changed before it asked", () => {
    const changedAt = new Date("2026-12-01T12:00:00Z");

    expect(
      evaluate({
        issue: { updatedAt: ASKED_AT },
        now: RELEASE_RUN,
        timeline: [assigned, commentBy(BOT, askedBody(changedAt), ASKED_AT)],
      })
    ).toMatchObject({ action: "release", activityAt: changedAt });
  });

  it("takes up a release that failed after its comment", () => {
    const body = staleClaimReleasedComment({
      assignees: ["octocat"],
      request: {
        activityAt: CLAIMED_AT,
        commentId: 1,
        releaseOn: RELEASE_ON,
      },
    });

    expect(
      evaluateAsked([commentBy(BOT, body, RELEASE_RUN, 2)], {
        updatedAt: RELEASE_RUN,
      })
    ).toMatchObject({ action: "release" });
  });

  const ANSWERED_AT = new Date("2026-12-10T00:00:00Z");

  it.each<[string, ClaimTimelineEntry[], Date]>([
    [
      "a comment",
      [commentBy("octocat", "Still on it.", ANSWERED_AT, 2)],
      ANSWERED_AT,
    ],
    [
      "a push to a pull request that refers to it",
      [
        {
          at: CLAIMED_AT,
          event: "cross-referenced",
          pullRequestUpdatedAt: ANSWERED_AT,
        },
      ],
      ASKED_AT,
    ],
    ["a change of status", [], ANSWERED_AT],
  ])("takes %s for an answer", (_, entries, updatedAt) => {
    expect(evaluateAsked(entries, { updatedAt })).toMatchObject({
      action: "leave",
      activityAt: ANSWERED_AT,
      idleDays: 5,
    });
  });

  it("takes a comment made while it asked for an answer", () => {
    expect(
      evaluateAsked([commentBy("octocat", "On it.", ASKED_AT, 2)])
    ).toMatchObject({ action: "leave", activityAt: ASKED_AT });
  });

  it("takes an edit of the description right after its comment for an answer", () => {
    const editedAt = new Date(ASKED_AT.getTime() + 1000);

    expect(
      evaluate({
        bodyEditedAt: editedAt,
        issue: { updatedAt: editedAt },
        now: RELEASE_RUN,
        timeline: [assigned, asked],
      })
    ).toMatchObject({ action: "leave", activityAt: editedAt });
  });

  it("takes an edit of a comment right after its own for an answer", () => {
    const editedAt = new Date(ASKED_AT.getTime() + 1000);

    expect(
      evaluateAsked(
        [
          {
            ...commentBy("octocat", "On it.", CLAIMED_AT, 2),
            updatedAt: editedAt,
          },
        ],
        { updatedAt: editedAt }
      )
    ).toMatchObject({ action: "leave", activityAt: editedAt });
  });

  it("asks again when the issue is quiet again after an answer", () => {
    expect(
      evaluate({
        issue: { updatedAt: ANSWERED_AT },
        now: new Date("2026-12-17T01:00:00Z"),
        timeline: [
          assigned,
          asked,
          commentBy("octocat", "Still on it.", ANSWERED_AT, 2),
        ],
      })
    ).toMatchObject({
      action: "ask",
      activityAt: ANSWERED_AT,
      releaseOn: "2026-12-24",
    });
  });

  it.each([
    ["by someone else", commentBy("mallory", askedBody(), ASKED_AT)],
    [
      "with a broken marker",
      commentBy(BOT, askedBody(CLAIMED_AT, "2026-99-99"), ASKED_AT),
    ],
  ])("does not release for a request %s", (_, entry) => {
    expect(
      evaluate({
        issue: { updatedAt: ASKED_AT },
        now: new Date("2026-12-20T01:00:00Z"),
        timeline: [assigned, entry],
      })
    ).toMatchObject({ action: "ask" });
  });
});

describe(isIssueClaimed, () => {
  it("accepts an open issue that is assigned and In progress", () => {
    expect(isIssueClaimed(claimed)).toBeTruthy();
  });
});

describe(isLongUnchanged, () => {
  it("accepts an issue on the day the bot named, earlier in the day", () => {
    expect(isLongUnchanged({ updatedAt: ASKED_AT }, RELEASE_RUN)).toBeTruthy();
  });

  it("refuses an issue updated in the last days", () => {
    expect(
      isLongUnchanged(claimed, new Date("2026-12-06T00:00:00Z"))
    ).toBeFalsy();
  });
});

describe(staleClaimAskedComment, () => {
  it("mentions the assignees and names the day", () => {
    const body = staleClaimAskedComment({
      activityAt: CLAIMED_AT,
      assignees: ["octocat", "hubot"],
      idleDays: 7,
      releaseOn: RELEASE_ON,
    });

    expect(body).toContain("\n@octocat @hubot This issue");
    expect(body).toContain("myself on 2026-12-15 (UTC)");
  });
});
