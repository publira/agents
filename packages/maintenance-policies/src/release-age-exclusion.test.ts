import { describe, expect, it } from "vitest";

import {
  combineReleaseAgeExclusionVerdicts,
  evaluateReleaseAgeExclusion,
  findReleaseAgeExclusionKeepReason,
  isPackageNamePattern,
  matchesPackageNamePattern,
} from "./release-age-exclusion.ts";

const ONE_DAY = 1440;

const publishTimes = new Map([
  ["16.3.7", new Date("2026-09-20T10:00:00.000Z")],
  ["16.3.8", new Date("2026-09-30T08:00:00.000Z")],
]);

describe(evaluateReleaseAgeExclusion, () => {
  it("keeps an entry that exempts every version", () => {
    expect(
      evaluateReleaseAgeExclusion({
        minimumReleaseAge: ONE_DAY,
        now: new Date("2026-10-10T00:00:00.000Z"),
        versions: [],
        publishTimes,
      })
    ).toStrictEqual({ action: "keep", reason: "unpinned" });
  });

  it("waits while a pinned version is inside the window", () => {
    expect(
      evaluateReleaseAgeExclusion({
        minimumReleaseAge: ONE_DAY,
        now: new Date("2026-09-30T20:00:00.000Z"),
        versions: ["16.3.7", "16.3.8"],
        publishTimes,
      })
    ).toStrictEqual({
      action: "waiting",
      availableAt: new Date("2026-10-01T08:00:00.000Z"),
    });
  });

  it("expires an entry once the newest pinned version leaves the window", () => {
    expect(
      evaluateReleaseAgeExclusion({
        minimumReleaseAge: ONE_DAY,
        now: new Date("2026-10-01T08:00:00.000Z"),
        versions: ["16.3.7", "16.3.8"],
        publishTimes,
      })
    ).toStrictEqual({
      action: "expired",
      availableAt: new Date("2026-10-01T08:00:00.000Z"),
    });
  });

  it("cannot judge a version the registry does not list", () => {
    expect(
      evaluateReleaseAgeExclusion({
        minimumReleaseAge: ONE_DAY,
        now: new Date("2026-10-10T00:00:00.000Z"),
        versions: ["16.3.8", "16.3.9"],
        publishTimes,
      })
    ).toStrictEqual({ action: "unknown", missingVersions: ["16.3.9"] });
  });
});

const PUBLIC_NPM = "https://registry.npmjs.org/";

describe(findReleaseAgeExclusionKeepReason, () => {
  it.each([
    ["next", ["16.3.8"]],
    ["@next/env", ["16.3.8"]],
    ["webpack", ["4.47.0", "5.102.1"]],
    ["@buf/sdk", ["2.13.0-20260414192239-c17df5b2beca.1"]],
    ["@oxlint/binding-*", ["1.98.0"]],
    ["@next/*", ["16.3.8"]],
  ])("judges %s@%j", (name, versions) => {
    expect(
      findReleaseAgeExclusionKeepReason({
        registryUrl: PUBLIC_NPM,
        name,
        versions,
      })
    ).toBeUndefined();
  });

  it.each([
    ["@publira/*", []],
    ["next", []],
    ["@oxlint/binding-*", []],
    ["@oxlint/binding-*", ["^1.98.0"]],
    // Patterns pnpm refuses in an entry that pins versions.
    ["oxlint-*", ["1.98.0"]],
    ["@ox*/binding-linux-x64-gnu", ["1.98.0"]],
    ["next", ["^16.3.0"]],
    ["next", ["16.3"]],
    ["next", ["latest"]],
    ["webpack", ["5.102.1", "5.x"]],
  ])("keeps %s@%j as unpinned", (name, versions) => {
    expect(
      findReleaseAgeExclusionKeepReason({
        registryUrl: PUBLIC_NPM,
        name,
        versions,
      })
    ).toBe("unpinned");
  });

  it.each([
    "https://buf.build/gen/npm/v1",
    "https://npm.jsr.io/",
    "http://registry.npmjs.org/",
    // An environment variable pnpm would substitute.
    `\${NPM_REGISTRY}`,
  ])("keeps a package from %s", (registryUrl) => {
    expect(
      findReleaseAgeExclusionKeepReason({
        name: "@buf/sdk",
        versions: ["1.0.0"],
        registryUrl,
      })
    ).toBe("other-registry");
  });

  it("accepts the public registry without its trailing slash", () => {
    expect(
      findReleaseAgeExclusionKeepReason({
        name: "next",
        registryUrl: "https://registry.npmjs.org",
        versions: ["16.3.8"],
      })
    ).toBeUndefined();
  });
});

describe(isPackageNamePattern, () => {
  it.each(["@oxlint/binding-*", "@oxlint/*", "@oxlint/binding-*-gnu"])(
    "accepts %s",
    (pattern) => {
      expect(isPackageNamePattern(pattern)).toBeTruthy();
    }
  );

  it.each([
    "@oxlint/binding-linux-x64-gnu",
    "oxlint-*",
    "*",
    "@ox*/binding",
    "@*/binding",
    "@oxlint/Binding-*",
    "!@oxlint/binding-*",
  ])("rejects %s", (pattern) => {
    expect(isPackageNamePattern(pattern)).toBeFalsy();
  });
});

describe(matchesPackageNamePattern, () => {
  it.each([
    ["@oxlint/binding-*", "@oxlint/binding-linux-x64-gnu"],
    ["@oxlint/*", "@oxlint/plugins"],
    ["@oxlint/binding-*-gnu", "@oxlint/binding-linux-x64-gnu"],
    ["@oxlint/*-*-*", "@oxlint/binding-linux-x64-gnu"],
    ["@oxlint/binding-*", "@oxlint/binding-"],
  ])("matches %s to %s", (pattern, name) => {
    expect(matchesPackageNamePattern(pattern, name)).toBeTruthy();
  });

  it.each([
    ["@oxlint/binding-*", "@oxlint/plugins"],
    ["@oxlint/binding-*", "oxlint"],
    ["@oxlint/binding-*-gnu", "@oxlint/binding-linux-x64-musl"],
    ["@oxlint/binding-*-binding", "@oxlint/binding"],
    // The dot is no wildcard.
    ["@oxlint/binding.*", "@oxlint/binding-linux-x64-gnu"],
  ])("does not match %s to %s", (pattern, name) => {
    expect(matchesPackageNamePattern(pattern, name)).toBeFalsy();
  });
});

const expired = (availableAt: string) =>
  ({ action: "expired", availableAt: new Date(availableAt) }) as const;

const waiting = (availableAt: string) =>
  ({ action: "waiting", availableAt: new Date(availableAt) }) as const;

describe(combineReleaseAgeExclusionVerdicts, () => {
  it("keeps an entry that matches no package", () => {
    expect(combineReleaseAgeExclusionVerdicts([])).toStrictEqual({
      action: "keep",
      reason: "unmatched",
    });
  });

  it("expires an entry once every package has, as late as the last", () => {
    expect(
      combineReleaseAgeExclusionVerdicts([
        expired("2026-12-15T12:25:00.000Z"),
        expired("2026-12-15T12:26:00.000Z"),
      ])
    ).toStrictEqual(expired("2026-12-15T12:26:00.000Z"));
  });

  it("waits while any package is inside the window", () => {
    expect(
      combineReleaseAgeExclusionVerdicts([
        waiting("2026-12-16T12:00:00.000Z"),
        expired("2026-12-15T12:26:00.000Z"),
      ])
    ).toStrictEqual(waiting("2026-12-16T12:00:00.000Z"));
  });

  it("cannot judge an entry while a package's version is unknown", () => {
    expect(
      combineReleaseAgeExclusionVerdicts([
        waiting("2026-12-16T12:00:00.000Z"),
        { action: "unknown", missingVersions: ["1.98.0"] },
        { action: "unknown", missingVersions: ["1.98.0"] },
      ])
    ).toStrictEqual({ action: "unknown", missingVersions: ["1.98.0"] });
  });

  it("keeps an entry when it has to keep any package", () => {
    expect(
      combineReleaseAgeExclusionVerdicts([
        expired("2026-12-15T12:26:00.000Z"),
        { action: "keep", reason: "other-registry" },
      ])
    ).toStrictEqual({ action: "keep", reason: "other-registry" });
  });
});
