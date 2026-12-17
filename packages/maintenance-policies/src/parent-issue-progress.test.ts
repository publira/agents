import { describe, expect, it } from "vitest";

import {
  evaluateParentIssueProgress,
  isIssueStarted,
  isParentIssueStartable,
} from "./parent-issue-progress.ts";

// A sub-issue in a status of the category, closed by the statuses that
// close an issue.
const withCategory = (category: string) => ({
  state: ["completed", "duplicate", "not_planned"].includes(category)
    ? "closed"
    : "open",
  status: { category },
});

const none = { state: "open", status: null };

describe(evaluateParentIssueProgress, () => {
  it.each([
    ["in the backlog", { category: "backlog" }, "started"],
    ["to do", { category: "planned" }, "started"],
    ["without a status", null, "started"],
    [
      "in the backlog, with a sub-issue done",
      { category: "backlog" },
      "completed",
    ],
  ])("starts an open issue %s", (_, parentStatus, subIssueCategory) => {
    expect(
      evaluateParentIssueProgress({
        state: "open",
        status: parentStatus,
        subIssues: [
          withCategory("planned"),
          withCategory(subIssueCategory),
          none,
        ],
      })
    ).toStrictEqual({ action: "start" });
  });

  it.each([
    [
      "a closed issue",
      { state: "closed", status: { category: "completed" }, subIssues: [] },
      "it is closed",
    ],
    [
      "an issue already in progress",
      { state: "open", status: { category: "started" }, subIssues: [] },
      "its status is already started",
    ],
    [
      "an issue without sub-issues",
      { state: "open", status: { category: "backlog" }, subIssues: [] },
      "it has no sub-issues",
    ],
    [
      "an issue whose sub-issues are not started",
      {
        state: "open",
        status: { category: "planned" },
        subIssues: [withCategory("backlog"), withCategory("planned"), none],
      },
      "none of its 3 sub-issues is started",
    ],
    [
      "an issue whose sub-issues were closed without work",
      {
        state: "open",
        status: { category: "backlog" },
        subIssues: [
          withCategory("not_planned"),
          withCategory("duplicate"),
          withCategory("planned"),
        ],
      },
      "none of its 3 sub-issues is started",
    ],
    [
      "an issue whose sub-issues are all closed, which closes it instead",
      {
        state: "open",
        status: { category: "backlog" },
        subIssues: [withCategory("completed"), withCategory("not_planned")],
      },
      "all of its sub-issues are closed",
    ],
  ])("leaves %s", (_, input, reason) => {
    expect(evaluateParentIssueProgress(input)).toStrictEqual({
      action: "leave",
      reason,
    });
  });
});

describe(isParentIssueStartable, () => {
  it.each([
    ["open", { category: "backlog" }, true],
    ["open", { category: "planned" }, true],
    ["open", null, true],
    ["open", { category: "started" }, false],
    ["closed", { category: "completed" }, false],
    ["closed", null, false],
  ])(
    "tells whether a %s issue with %o can be started",
    (state, status, startable) => {
      expect(isParentIssueStartable({ state, status })).toBe(startable);
    }
  );
});

describe(isIssueStarted, () => {
  it.each([
    [{ category: "started" }, true],
    [{ category: "completed" }, true],
    [{ category: "backlog" }, false],
    [{ category: "planned" }, false],
    [{ category: "not_planned" }, false],
    [{ category: "duplicate" }, false],
    [null, false],
  ])("tells whether an issue with %o is started", (status, started) => {
    expect(isIssueStarted(status)).toBe(started);
  });
});
