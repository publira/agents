import { describe, expect, it } from "vitest";

import {
  branchCleanupSkipReason,
  parseBranchCleanupConfig,
} from "./branch-cleanup.ts";

const evidence = {
  activity: { at: "2026-12-20T10:00:00Z", headSha: "tip", id: 1 },
  branch: "work",
  config: {
    exclude: ["release/**", "keep"],
    inactiveDays: 7,
    issueRepositories: [],
  },
  defaultBranch: "main",
  now: Date.parse("2026-12-27T10:00:00Z"),
  sha: "tip",
};

describe(parseBranchCleanupConfig, () => {
  it("defaults to seven days and requires a declaration of issue sources", () => {
    expect(parseBranchCleanupConfig("issueRepositories: []")).toStrictEqual({
      config: { exclude: [], inactiveDays: 7, issueRepositories: [] },
      result: "valid",
    });
    expect(parseBranchCleanupConfig("{}")).toMatchObject({ result: "invalid" });
  });

  it.each([
    "inactiveDays: 0",
    "inactiveDays: 366",
    "exclude: ['release/*']",
    "unexpected: true",
  ])("rejects an invalid setting (%s)", (setting) => {
    expect(
      parseBranchCleanupConfig(`issueRepositories: []\n${setting}`)
    ).toMatchObject({
      result: "invalid",
    });
  });
});

describe(branchCleanupSkipReason, () => {
  it("allows a branch at the exact inactivity threshold", () => {
    expect(branchCleanupSkipReason(evidence)).toBeUndefined();
  });

  it.each([
    ["main", "default-branch"],
    ["release/v1", "configured-exclusion"],
    ["keep", "configured-exclusion"],
  ])("keeps %s", (branch, reason) => {
    expect(branchCleanupSkipReason({ ...evidence, branch })).toBe(reason);
  });

  it("requires recent enough evidence of the current ref, regardless of commit dates", () => {
    expect(branchCleanupSkipReason({ ...evidence, activity: undefined })).toBe(
      "missing-matching-activity"
    );
    expect(branchCleanupSkipReason({ ...evidence, sha: "changed" })).toBe(
      "missing-matching-activity"
    );
    expect(
      branchCleanupSkipReason({
        ...evidence,
        activity: { ...evidence.activity, at: "2026-12-26T10:00:00Z" },
      })
    ).toBe("recent-activity");
  });
});
