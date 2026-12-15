import { describe, expect, it } from "vitest";

import { evaluateWaitingForRelease } from "./waiting-for-release.ts";

const labeledAt = new Date("2026-12-14T09:30:00Z");

describe(evaluateWaitingForRelease, () => {
  it("clears a label applied to the default branch the release contains", () => {
    expect(
      evaluateWaitingForRelease({
        labeledAt,
        releaseContainsLabeledBranch: true,
      })
    ).toStrictEqual({ action: "clear" });
  });

  it.each([
    [
      "the release does not contain the branch it was applied to",
      { labeledAt, releaseContainsLabeledBranch: false },
      "the release does not contain the default branch as it was when the label was applied, so it may not carry the prerequisite",
    ],
    [
      "the branch had no commit by then",
      { labeledAt, releaseContainsLabeledBranch: undefined },
      "the default branch had no commit when the label was applied",
    ],
    [
      "no event tells when it was applied",
      { labeledAt: undefined, releaseContainsLabeledBranch: undefined },
      "no event tells when the label was applied",
    ],
  ])("leaves a label when %s", (_, input, reason) => {
    expect(evaluateWaitingForRelease(input)).toStrictEqual({
      action: "leave",
      reason,
    });
  });
});
