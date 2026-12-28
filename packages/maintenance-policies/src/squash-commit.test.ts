import { describe, expect, it } from "vitest";

import {
  composeSquashMessage,
  evaluateSquashCheckScope,
} from "./squash-commit.ts";

const ADOPTED = JSON.stringify({
  devDependencies: { "@publira/commitlint-config": "catalog:" },
});

const SETTINGS = { allowed: true, message: "PR_BODY", title: "PR_TITLE" };

describe(composeSquashMessage, () => {
  it("puts the number after the title and the body below a blank line", () => {
    expect(
      composeSquashMessage({
        body: "Text.\r\n\r\nAssisted-by: Claude Code\r\n",
        number: 70,
        title: "feat: x",
      })
    ).toBe("feat: x (#70)\n\nText.\n\nAssisted-by: Claude Code");
  });

  it("is the header alone without a description", () => {
    expect(
      composeSquashMessage({ body: "", number: 70, title: "feat: x" })
    ).toBe("feat: x (#70)");
  });
});

describe(evaluateSquashCheckScope, () => {
  it("checks a repository that depends on the preset and squashes with both", () => {
    expect(
      evaluateSquashCheckScope({ packageJson: ADOPTED, settings: SETTINGS })
    ).toStrictEqual({ result: "checked" });
  });

  it("reads the dependencies whatever devEngines declares", () => {
    expect(
      evaluateSquashCheckScope({
        packageJson: JSON.stringify({
          devDependencies: { "@publira/commitlint-config": "catalog:" },
          devEngines: { packageManager: "pnpm@12.31.0" },
        }),
        settings: SETTINGS,
      })
    ).toStrictEqual({ result: "checked" });
  });

  it.each([
    [
      "the default branch has no root package.json",
      { packageJson: undefined, settings: SETTINGS },
    ],
    [
      "the root package.json is not JSON",
      { packageJson: "{", settings: SETTINGS },
    ],
    [
      "the root package.json does not depend on @publira/commitlint-config",
      { packageJson: "{}", settings: SETTINGS },
    ],
    [
      "the repository does not allow squash merges",
      { packageJson: ADOPTED, settings: { ...SETTINGS, allowed: false } },
    ],
    [
      "the repository's squash merges take COMMIT_OR_PR_TITLE and PR_BODY, not the title and the description",
      {
        packageJson: ADOPTED,
        settings: { ...SETTINGS, title: "COMMIT_OR_PR_TITLE" },
      },
    ],
    [
      "the repository's squash merges take PR_TITLE and COMMIT_MESSAGES, not the title and the description",
      {
        packageJson: ADOPTED,
        settings: { ...SETTINGS, message: "COMMIT_MESSAGES" },
      },
    ],
  ])("exempts a repository when %s", (reason, input) => {
    expect(evaluateSquashCheckScope(input)).toStrictEqual({
      result: "exempt",
      reason,
    });
  });

  it("cannot tell without the settings", () => {
    expect(
      evaluateSquashCheckScope({ packageJson: ADOPTED, settings: {} })
    ).toMatchObject({ result: "unknown" });
  });
});
