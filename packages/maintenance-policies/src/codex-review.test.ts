import { describe, expect, it } from "vitest";

import {
  CODEX_LOGIN,
  evaluateCodexReview,
  isCodexReviewSummary,
} from "./codex-review.ts";
import type { CodexReviewComment } from "./codex-review.ts";

const HEAD = "478e60e1a647c055b27430fbc310c707c865badb";
const OTHER = "24d15df15b12f2e5c3e57851253c42b594ae8cf6";
const MARKER = "<!-- codex-pull-request-review-summary -->";
const UNSUPPORTED = "Codex's review summary is not in the supported format";

const CLEAN = {
  commit_sha: HEAD,
  has_any_findings: false,
  has_unresolved_findings: false,
  status: "completed",
};

const NOT_RUN = {
  commit_sha: null,
  has_any_findings: null,
  has_unresolved_findings: null,
  status: null,
};

type CodeReview = Record<string, boolean | number | string | null | undefined>;

const bodyOf = (state: Record<string, CodeReview>) =>
  `${MARKER}\n<!-- codex-review-state:v1 ${JSON.stringify(state)} -->\n\n<details>\nCodex Review Summary\n</details>`;

const body = (codeReview: CodeReview = {}) =>
  bodyOf({
    code_review: { ...CLEAN, ...codeReview },
    security_review: NOT_RUN,
  });

const comment = (
  overrides: Partial<CodexReviewComment> = {}
): CodexReviewComment => ({
  author: { id: 199_175_422, login: CODEX_LOGIN },
  body: body(),
  editor: CODEX_LOGIN,
  id: 7_981_927_768,
  url: "https://github.com/publira/agents/pull/474#issuecomment-7981927768",
  ...overrides,
});

const clean = {
  result: "clean",
  summary: { id: comment().id, url: comment().url },
};

describe(isCodexReviewSummary, () => {
  it("goes by the login and the first line", () => {
    expect(isCodexReviewSummary(body(), CODEX_LOGIN)).toBeTruthy();
    expect(isCodexReviewSummary(body(), "ykzts")).toBeFalsy();
    expect(isCodexReviewSummary(`> ${body()}`, CODEX_LOGIN)).toBeFalsy();
  });
});

describe(evaluateCodexReview, () => {
  it.each([
    ["Codex edited", comment()],
    ["nobody edited", comment({ editor: null })],
    [
      "has other line endings",
      comment({ body: body().replaceAll("\n", "\r\n") }),
    ],
    [
      "names no security review",
      comment({ body: bodyOf({ code_review: CLEAN }) }),
    ],
  ])(
    "takes a completed review without findings from a summary that %s",
    (_label, summary) => {
      expect(evaluateCodexReview([summary], HEAD)).toStrictEqual(clean);
    }
  );

  it("leaves the other comments out", () => {
    expect(
      evaluateCodexReview(
        [
          comment({ author: { login: "ykzts" }, body: body(), editor: null }),
          comment({ author: null }),
          comment({ body: "<!-- codex-review-receipt:v1 -->\n\nCodex Review" }),
          comment(),
        ],
        HEAD
      )
    ).toStrictEqual(clean);
  });

  it.each([
    ["a user's copy", { author: { login: "ykzts" } }],
    [
      "another bot",
      { author: { id: 199_175_422, login: "codex-connector[bot]" } },
    ],
    [
      "another account that took the login",
      { author: { id: 1, login: CODEX_LOGIN } },
    ],
    ["a deleted account", { author: null }],
    ["a quoted summary", { body: `> ${body()}` }],
  ])("does not trust %s", (_label, overrides) => {
    expect(evaluateCodexReview([comment(overrides)], HEAD)).toStrictEqual({
      reason: "Codex posted no review summary",
      result: "unverified",
    });
  });

  it("does not trust a summary someone else edited", () => {
    expect(
      evaluateCodexReview([comment({ editor: "ykzts" })], HEAD)
    ).toStrictEqual({
      reason: "ykzts edited Codex's review summary",
      result: "unverified",
    });
  });

  it.each([
    ["no state", `${MARKER}\n\n<details>`],
    ["another version", body().replace("state:v1", "state:v2")],
    [
      "a state that is not JSON",
      body().replace('"code_review"', "code_review"),
    ],
    ["a state further down", body().replace("\n", "\n\n")],
    ["two states", `${body()}\n${body()}`],
    ["no code review", bodyOf({ security_review: CLEAN })],
    ["an unknown field", body({ confidence: 1 })],
    ["an unknown review", bodyOf({ code_review: CLEAN, style_review: CLEAN })],
    ["a missing flag", body({ has_any_findings: undefined })],
    ["a flag that is no boolean", body({ has_any_findings: "false" })],
    ["a short commit SHA", body({ commit_sha: HEAD.slice(0, 7) })],
  ])("does not read a summary with %s", (_label, text) => {
    expect(evaluateCodexReview([comment({ body: text })], HEAD)).toStrictEqual({
      reason: UNSUPPORTED,
      result: "unverified",
    });
  });

  it.each([
    [
      { commit_sha: OTHER },
      "Codex's latest code review is of 24d15df, not of the head",
    ],
    [
      { commit_sha: OTHER, has_any_findings: true },
      "Codex's latest code review is of 24d15df, not of the head",
    ],
    [{ commit_sha: null }, "Codex's review summary names no reviewed commit"],
    [
      {
        has_any_findings: null,
        has_unresolved_findings: null,
        status: "running",
      },
      `Codex's code review of the head is not completed: "running"`,
    ],
    [
      { status: "failed" },
      `Codex's code review of the head is not completed: "failed"`,
    ],
    [
      { status: null },
      "Codex's code review of the head is not completed: null",
    ],
    [
      { has_unresolved_findings: null },
      "Codex's review summary does not tell whether it found anything",
    ],
  ])("concludes nothing from %j", (state, reason) => {
    expect(
      evaluateCodexReview([comment({ body: body(state) })], HEAD)
    ).toStrictEqual({ reason, result: "unverified" });
  });

  it.each([
    { has_any_findings: true },
    { has_unresolved_findings: true },
    { has_any_findings: true, has_unresolved_findings: true },
    { has_any_findings: true, status: "running" },
  ])("reports the findings of %j", (state) => {
    expect(
      evaluateCodexReview([comment({ body: body(state) })], HEAD)
    ).toStrictEqual({
      reason: "Codex reports findings on the head",
      result: "findings",
    });
  });

  it("does not take a security review for the code review", () => {
    const securityOnly = bodyOf({
      code_review: NOT_RUN,
      security_review: CLEAN,
    });

    expect(
      evaluateCodexReview([comment({ body: securityOnly })], HEAD)
    ).toMatchObject({ result: "unverified" });
  });

  it("takes several summaries for findings only", () => {
    expect(evaluateCodexReview([comment(), comment()], HEAD)).toStrictEqual({
      reason: "Codex posted 2 review summaries, so which one counts is unclear",
      result: "unverified",
    });
    expect(
      evaluateCodexReview(
        [comment(), comment({ body: body({ has_any_findings: true }) })],
        HEAD
      )
    ).toMatchObject({ result: "findings" });
  });
});
