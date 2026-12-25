import { tmpdir } from "node:os";

import load from "@commitlint/load";
import { describe, expect, it } from "vitest";

import {
  COMMITLINT_PARSER_OPTIONS,
  COMMITLINT_PLUGINS,
  COMMITLINT_RULES,
  lintCommitMessage,
} from "./lint-commit-message.ts";

const rulesOf = async (message: string) => {
  const broken = await lintCommitMessage(message);

  return broken.map(({ name }) => name);
};

describe(lintCommitMessage, () => {
  it("applies what commitlint loads from the preset", async () => {
    const loaded = await load(
      {
        extends: [import.meta.resolve("@publira/commitlint-config").slice(7)],
      },
      // Where commitlint finds no configuration of a repository.
      { cwd: tmpdir() }
    );

    expect(COMMITLINT_RULES).toStrictEqual(loaded.rules);
    expect(Object.values(COMMITLINT_PLUGINS)).toStrictEqual(
      Object.values(loaded.plugins)
    );
    expect(loaded.parserPreset?.parserOpts).toStrictEqual(
      COMMITLINT_PARSER_OPTIONS
    );
    // Neither is passed on to commitlint.
    expect(loaded.ignores).toBeUndefined();
    expect(loaded.defaultIgnores).toBeUndefined();
  });

  it.each([
    "feat: x (#70)",
    "feat(core)!: remove the alias (#70)\n\nBREAKING CHANGE: it is gone.",
    'Revert "Anything at all" (#70)',
    `docs: x (#70)\n\n${"long ".repeat(50)}\n\n日本語\n\nAssisted-by: Claude Code`,
  ])("accepts %s", async (message) => {
    await expect(rulesOf(message)).resolves.toStrictEqual([]);
  });

  it.each([
    ["Add a check (#70)", ["subject-empty", "type-empty"]],
    [`feat: ${"x".repeat(89)} (#70)`, ["header-max-length"]],
    ["feat: 確認を追加 (#70)", ["publira/header-cjk"]],
    [
      "feat: x (#70)\n\nText.\n\nCo-authored-by: Claude Code <noreply@anthropic.com>",
      ["publira/agent-attribution"],
    ],
    [
      "feat: x (#70)\n\nText.\n\nAssisted-by: Claude Code:",
      ["publira/assisted-by-format"],
    ],
  ])("refuses %s", async (message, rules) => {
    await expect(rulesOf(message)).resolves.toStrictEqual(rules);
  });

  it("says what is wrong", async () => {
    await expect(lintCommitMessage("feat: x. (#70).")).resolves.toStrictEqual([
      {
        message: "subject may not end with full stop",
        name: "subject-full-stop",
      },
    ]);
  });
});
