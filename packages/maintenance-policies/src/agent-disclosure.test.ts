import { describe, expect, it } from "vitest";

import {
  evaluateAgentDisclosures,
  formatAgentDisclosure,
  readAgentDisclosures,
} from "./agent-disclosure.ts";
import type { AgentDisclosureInput } from "./agent-disclosure.ts";

const CLAUDE = "Assisted-by: Claude Code:claude-opus-5-5";
const CODEX = "Assisted-by: Codex CLI:gpt-5";
const claude = { agent: "Claude Code", model: "claude-opus-5-5" };
const codex = { agent: "Codex CLI", model: "gpt-5" };

describe(readAgentDisclosures, () => {
  it.each([
    ["the trailer", `fix: x\n\n${CLAUDE}\n`],
    [
      "the key in another case",
      "fix: x\n\nASSISTED-BY: Claude Code:claude-opus-5-5",
    ],
    ["CRLF line endings", `fix: x\r\n\r\nBody.\r\n\r\n${CLAUDE}\r\n\r\n`],
    [
      "the trailer among others",
      `fix: x\n\nFixes: #1\n${CLAUDE}\nSigned-off-by: A <a@example.com>`,
    ],
    [
      "the trailer above a cherry-pick line",
      `fix: x\n\n${CLAUDE}\n(cherry picked from commit 0123abc)`,
    ],
    [
      "a folded value",
      "fix: x\n\nAssisted-by: Claude Code:\n  claude-opus-5-5",
    ],
    ["a repeated value", `fix: x\n\n${CLAUDE}\n${CLAUDE}`],
  ])("reads %s", (_, message) => {
    expect(readAgentDisclosures(message)).toStrictEqual([claude]);
  });

  it("reads an agent without a model", () => {
    expect(readAgentDisclosures("fix: x\n\nAssisted-by: Cursor")).toStrictEqual(
      [{ agent: "Cursor" }]
    );
  });

  it.each([
    ["the subject", CLAUDE],
    ["prose above the last block", `fix: x\n\n${CLAUDE}\n\nMore prose.`],
    ["a paragraph that is not all trailers", `fix: x\n\nSome prose\n${CLAUDE}`],
    ["an empty value", "fix: x\n\nAssisted-by:"],
    ["another trailer", "fix: x\n\nCo-authored-by: A <a@example.com>"],
  ])("ignores %s", (_, message) => {
    expect(readAgentDisclosures(message)).toStrictEqual([]);
  });
});

describe(formatAgentDisclosure, () => {
  it("writes the trailer with and without a model", () => {
    expect(
      [claude, { agent: "Cursor" }].map(formatAgentDisclosure)
    ).toStrictEqual([CLAUDE, "Assisted-by: Cursor"]);
  });
});

const commitsOf = (...messages: string[]) => ({
  commitCount: messages.length,
  commits: messages.map((message, index) => ({
    message,
    sha: index === messages.length - 1 ? "head" : `commit-${index}`,
  })),
});

const input: AgentDisclosureInput = {
  author: "ykzts",
  ...commitsOf(`feat: x\n\n${CLAUDE}`),
  body: `## Summary\n\nText.\n\n${CLAUDE}`,
  draft: false,
  headSha: "head",
  open: true,
};

const evaluate = (overrides: Partial<AgentDisclosureInput>) =>
  evaluateAgentDisclosures({ ...input, ...overrides });

describe(evaluateAgentDisclosures, () => {
  const matching = {
    action: "clear",
    reason: "the body ends with the disclosures of its commits",
  };

  it.each<[string, Partial<AgentDisclosureInput>]>([
    ["the same trailer", {}],
    [
      "trailing blank lines and CRLF",
      { body: `Text.\r\n\r\n${CLAUDE}\r\n\r\n` },
    ],
    ["nothing but the trailer", { body: CLAUDE }],
    [
      "the key in another case",
      { body: `Text.\n\nassisted-by: Claude Code:claude-opus-5-5` },
    ],
    [
      "mixed human and agent commits that repeat a value",
      commitsOf(`a\n\n${CLAUDE}`, "b", `c\n\n${CLAUDE}`),
    ],
    [
      "another order",
      {
        ...commitsOf(`a\n\n${CODEX}`, `b\n\n${CLAUDE}`),
        body: `Text.\n\n${CLAUDE}\n${CODEX}`,
      },
    ],
    [
      "an example in a code fence above the trailer",
      { body: `\`\`\`\n${CODEX}\n\`\`\`\n\n${CLAUDE}` },
    ],
  ])("accepts %s", (_, overrides) => {
    expect(evaluate(overrides)).toStrictEqual(matching);
  });

  it("asks for every agent in first-seen order", () => {
    expect(
      evaluate(commitsOf(`a\n\n${CLAUDE}`, `b\n\n${CLAUDE}`, `c\n\n${CODEX}`))
    ).toStrictEqual({
      action: "request",
      expected: [claude, codex],
      misplaced: [],
      missing: [codex],
      unexpected: [],
    });
  });

  it("keeps distinct models of one agent apart", () => {
    const other = { agent: "Claude Code", model: "claude-fable-5-1" };

    expect(
      evaluate(
        commitsOf(`a\n\n${CLAUDE}`, `b\n\n${formatAgentDisclosure(other)}`)
      )
    ).toMatchObject({ expected: [claude, other], missing: [other] });
  });

  it("tells an agent-only disclosure from one with a model", () => {
    expect(
      evaluate({ body: "Text.\n\nAssisted-by: Claude Code" })
    ).toMatchObject({
      missing: [claude],
      unexpected: [{ agent: "Claude Code" }],
    });
  });

  it("reports a disclosure that no commit has", () => {
    expect(evaluate({ body: `Text.\n\n${CLAUDE}\n${CODEX}` })).toMatchObject({
      missing: [],
      unexpected: [codex],
    });
  });

  it.each([
    ["without a blank line before it", `Text.\n${CLAUDE}`],
    ["with a paragraph below it", `Text.\n\n${CLAUDE}\n\nhttps://example.com`],
  ])("reports a trailer %s as misplaced", (_, body) => {
    expect(evaluate({ body })).toMatchObject({
      misplaced: [claude],
      missing: [],
    });
  });

  it.each([
    ["an empty body", ""],
    [
      "a mention in prose",
      "Adds the `Assisted-by: Claude Code:claude-opus-5-5` line.",
    ],
    ["an example in a code fence", `\`\`\`text\nfix: x\n\n${CLAUDE}\n\`\`\``],
    ["an example in a tilde fence", `~~~\n\n${CLAUDE}\n~~~`],
    ["an example in a fence left open", `\`\`\`\n\n${CLAUDE}`],
    [
      "a fence that a shorter run does not close",
      `\`\`\`\`\n\`\`\`\n\n${CLAUDE}\n\`\`\`\``,
    ],
  ])("reports the trailer as missing from %s", (_, body) => {
    expect(evaluate({ body })).toMatchObject({
      misplaced: [],
      missing: [claude],
    });
  });

  it.each([
    ["a person's pull request with a body-only disclosure", input.body],
    ["Renovate's", "<!--renovate-debug:e30=-->"],
  ])("has nothing to ask of %s without an assisted commit", (_, body) => {
    expect(
      evaluate({ ...commitsOf("chore(deps): update eve"), body })
    ).toStrictEqual({
      action: "clear",
      reason: "no commit discloses an agent",
    });
  });

  describe("on a Renovate pull request an agent helped with", () => {
    const renovate = {
      ...commitsOf("chore(deps): update eve", `fix: x\n\n${CLAUDE}`),
      author: "renovate[bot]",
      body: "Updates eve.\n\n<!--renovate-debug:e30=-->",
    };

    it.each([
      ["no trailers", renovate.body],
      ["different trailers", `Updates eve.\n\n${CODEX}`],
    ])("has nothing to ask of a description with %s", (_, body) => {
      expect(evaluate({ ...renovate, body })).toStrictEqual({
        action: "clear",
        reason: "Renovate rewrites its description",
      });
    });

    it.each<[string, Partial<AgentDisclosureInput>, string]>([
      ["closed", { open: false }, "it is not open"],
      ["a draft", { draft: true }, "it is a draft"],
      [
        "listed in part",
        { commitCount: 251 },
        "GitHub lists only 2 of its 251 commits",
      ],
    ])("still leaves one that is %s", (_, overrides, reason) => {
      expect(evaluate({ ...renovate, ...overrides })).toStrictEqual({
        action: "leave",
        reason,
      });
    });
  });

  it.each(["dependabot[bot]", "renovate", undefined])(
    "asks for the disclosure when the author is %s",
    (author) => {
      expect(evaluate({ author, body: "Text." })).toMatchObject({
        action: "request",
        missing: [claude],
      });
    }
  );

  it.each<[string, Partial<AgentDisclosureInput>, string]>([
    ["a closed pull request", { open: false }, "it is not open"],
    ["a draft", { draft: true }, "it is a draft"],
    [
      "one whose commits GitHub lists in part",
      { body: "", commitCount: 251 },
      "GitHub lists only 1 of its 251 commits",
    ],
    [
      "one whose head moved between the reads",
      { body: "", headSha: "new-head" },
      "the commits GitHub lists do not include the head new-head",
    ],
  ])("leaves %s", (_, overrides, reason) => {
    expect(evaluate(overrides)).toStrictEqual({ action: "leave", reason });
  });
});
