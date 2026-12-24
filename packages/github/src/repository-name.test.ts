import { describe, expect, it } from "vitest";

import { parseRepositoryName } from "./repository-name.ts";

describe(parseRepositoryName, () => {
  it("splits the owner and the repository", () => {
    expect(parseRepositoryName("publira/agents")).toStrictEqual({
      owner: "publira",
      repo: "agents",
    });
  });

  it("takes a name with a dot", () => {
    expect(parseRepositoryName("publira/.github")).toStrictEqual({
      owner: "publira",
      repo: ".github",
    });
  });

  it.each([
    "publira",
    "publira/",
    "/agents",
    "publira/agents/main",
    "../app",
    "publira/.",
    "publira/..",
    "publira/agents?ref=main",
    "publira/a b",
    `publira/${"a".repeat(101)}`,
  ])("rejects %j", (name) => {
    expect(() => parseRepositoryName(name)).toThrow(
      "Expected a repository as owner/repo"
    );
  });
});
