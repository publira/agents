import { describe, expect, it } from "vitest";

import { evaluateWaitingForRelease } from "./waiting-for-release.ts";

const taggedAt = new Date("2026-12-14T09:30:00Z");

describe(evaluateWaitingForRelease, () => {
  it.each([
    ["before the tagged commit", "2026-12-13T00:00:00Z"],
    ["at the tagged commit's time", "2026-12-14T09:30:00Z"],
  ])("clears a label applied %s", (_, labeledAt) => {
    expect(
      evaluateWaitingForRelease({ labeledAt: new Date(labeledAt), taggedAt })
    ).toStrictEqual({ action: "clear" });
  });

  it("leaves a label applied after the tagged commit", () => {
    expect(
      evaluateWaitingForRelease({
        labeledAt: new Date("2026-12-14T09:30:01Z"),
        taggedAt,
      })
    ).toStrictEqual({
      action: "leave",
      reason:
        "the label was applied after the tagged commit was made, so the release may not carry the prerequisite",
    });
  });

  it("leaves a label when no event tells when it was applied", () => {
    expect(
      evaluateWaitingForRelease({ labeledAt: undefined, taggedAt })
    ).toStrictEqual({
      action: "leave",
      reason: "no event tells when the label was applied",
    });
  });
});
