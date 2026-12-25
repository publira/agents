import { describe, expect, it } from "vitest";

import {
  evaluateConfigFiles,
  isConfigFilePath,
  isUnknownConfigFilePath,
  MAX_CONFIG_FILE_BYTES,
} from "./config-files.ts";
import type { ConfigFileReading, ConfigFilesInput } from "./config-files.ts";

const REGENERATE = ".chachamaru/regenerate.yml";
const REVIEW_SIZE = ".chachamaru/review-size.yml";

const valid: ConfigFileReading = {
  path: REVIEW_SIZE,
  result: "file",
  source: "weights: []",
};

const invalid: ConfigFileReading = {
  path: REGENERATE,
  result: "file",
  source: "command: task gen",
};

const evaluate = (
  configFiles: ConfigFileReading[],
  overrides: Partial<ConfigFilesInput> = {}
) =>
  evaluateConfigFiles({
    changedFileCount: 5,
    configFiles,
    draft: false,
    listedFileCount: 5,
    open: true,
    ...overrides,
  });

describe(isUnknownConfigFilePath, () => {
  it.each([
    [REGENERATE, true, false],
    [REVIEW_SIZE, true, false],
    [".chachamaru/regenerate.yaml", false, true],
    [".chachamaru/regenerate.yml/nested", false, true],
    ["docs/.chachamaru/regenerate.yml", false, false],
  ])("tells whether the bot knows %s", (path, known, unknown) => {
    expect(isConfigFilePath(path)).toBe(known);
    expect(isUnknownConfigFilePath(path)).toBe(unknown);
  });
});

describe(evaluateConfigFiles, () => {
  it("names each invalid file with its parser's reason and its schema", () => {
    expect(evaluate([valid, invalid])).toStrictEqual({
      action: "request",
      invalid: [
        {
          path: REGENERATE,
          reason: expect.stringMatching(
            /^\.chachamaru\/regenerate\.yml: .*triggers/u
          ),
          schemaUrl:
            "https://chachamaru.publira.dev/schemas/regenerate/v1.json",
        },
      ],
    });
  });

  it.each<[string, ConfigFileReading, string]>([
    [
      "a file over the limit",
      {
        path: REVIEW_SIZE,
        result: "too-large",
        size: MAX_CONFIG_FILE_BYTES + 1,
      },
      `${REVIEW_SIZE} is 65537 bytes, over the limit of 65536`,
    ],
    [
      "something that is no file",
      { path: REVIEW_SIZE, result: "not-a-file" },
      `${REVIEW_SIZE} is not a file`,
    ],
  ])("refuses %s", (_label, reading, reason) => {
    expect(evaluate([reading])).toMatchObject({
      action: "request",
      invalid: [{ reason }],
    });
  });

  it("cuts off a long reason", () => {
    const verdict = evaluate([
      {
        ...valid,
        source: `weights: [${Array.from({ length: 1000 }, () => "a").join(", ")}]`,
      },
    ]);

    expect(
      verdict.action === "request" && verdict.invalid[0]?.reason
    ).toHaveLength(2001);
  });

  it("clears valid files, and a pull request that changes none", () => {
    expect(evaluate([valid])).toStrictEqual({
      action: "clear",
      reason: "every file under .chachamaru/ that it changes is valid",
    });
    expect(evaluate([])).toStrictEqual({
      action: "clear",
      reason: "it changes no file under .chachamaru/ that the bot reads",
    });
  });

  it.each<[string, Partial<ConfigFilesInput>, string]>([
    ["a closed pull request", { open: false }, "it is not open"],
    ["a draft", { draft: true }, "it is a draft"],
  ])("leaves %s", (_label, overrides, reason) => {
    expect(evaluate([invalid], overrides)).toStrictEqual({
      action: "leave",
      reason,
    });
  });

  it("clears nothing when GitHub does not list every file", () => {
    const partial = { changedFileCount: 3001, listedFileCount: 3000 };

    expect(evaluate([valid], partial)).toStrictEqual({
      action: "leave",
      reason: "GitHub lists only 3000 of its 3001 changed files",
    });
    expect(evaluate([invalid], partial)).toMatchObject({ action: "request" });
  });

  it("clears nothing when the head does not hold a listed file", () => {
    expect(
      evaluate([valid, { path: REGENERATE, result: "missing" }])
    ).toMatchObject({ action: "leave" });
  });
});
