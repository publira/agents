import { describe, expect, it } from "vitest";

import {
  findAnsweredCodexThreads,
  listCodexThreadRepliers,
} from "./codex-review-threads.ts";
import type { CodexReviewThread } from "./codex-review-threads.ts";
import { CODEX_LOGIN } from "./codex-review.ts";

type Author = CodexReviewThread["comments"][number]["author"];

const person = (login: string): Author => ({ login, type: "User" });

const CODEX: Author = { id: 199_175_422, login: CODEX_LOGIN, type: "Bot" };
const CODERABBIT: Author = { id: 1, login: "coderabbitai[bot]", type: "Bot" };
const AUTHOR = person("ykzts");
const MAINTAINER = person("yykamei");
const OUTSIDER = person("outsider");

const threadBy = (...authors: Author[]): CodexReviewThread => ({
  comments: authors.map((author) => ({ author })),
  isResolved: false,
});

const context = { author: "ykzts", maintainers: new Set(["yykamei"]) };

describe(findAnsweredCodexThreads, () => {
  it.each([
    ["the author replied to", threadBy(CODEX, AUTHOR)],
    ["a maintainer replied to", threadBy(CODEX, MAINTAINER)],
    [
      "someone else replied to as well",
      threadBy(CODEX, OUTSIDER, AUTHOR, OUTSIDER),
    ],
    [
      "the author reacted to Codex's answer in",
      threadBy(CODEX, AUTHOR, CODEX, AUTHOR),
    ],
    [
      "an account deleted since had the last word in",
      threadBy(CODEX, AUTHOR, null),
    ],
  ])("takes a thread %s", (_label, thread) => {
    expect(findAnsweredCodexThreads([thread], context)).toStrictEqual([thread]);
  });

  it.each([
    ["resolved already", { ...threadBy(CODEX, AUTHOR), isResolved: true }],
    ["without a reply", threadBy(CODEX)],
    ["without a comment", threadBy()],
    ["only an outsider replied to", threadBy(CODEX, OUTSIDER)],
    ["only a deleted account replied to", threadBy(CODEX, null)],
    ["only a bot replied to", threadBy(CODEX, CODERABBIT)],
    ["whose last comment is Codex's", threadBy(CODEX, AUTHOR, CODEX)],
    ["the author started", threadBy(AUTHOR, MAINTAINER)],
    ["another bot started", threadBy(CODERABBIT, AUTHOR)],
    ["a deleted account started", threadBy(null, AUTHOR)],
    [
      "started by an account that took Codex's login",
      threadBy({ id: 1, login: CODEX_LOGIN, type: "Bot" }, AUTHOR),
    ],
    [
      "started by an account of another login",
      threadBy({ id: 199_175_422, login: "codex[bot]", type: "Bot" }, AUTHOR),
    ],
  ])("leaves a thread %s", (_label, thread) => {
    expect(findAnsweredCodexThreads([thread], context)).toStrictEqual([]);
  });

  it("takes a reply by a bot that opened the pull request", () => {
    const thread = threadBy(CODEX, CODERABBIT);

    expect(
      findAnsweredCodexThreads([thread], {
        author: "coderabbitai[bot]",
        maintainers: new Set(),
      })
    ).toStrictEqual([thread]);
  });

  it("does not take Codex's own reply on a pull request it opened", () => {
    expect(
      findAnsweredCodexThreads([threadBy(CODEX, CODEX, OUTSIDER)], {
        author: CODEX_LOGIN,
        maintainers: new Set(),
      })
    ).toStrictEqual([]);
  });

  it("matches nobody to an author deleted since", () => {
    expect(
      findAnsweredCodexThreads([threadBy(CODEX, null, OUTSIDER)], {
        author: undefined,
        maintainers: new Set(),
      })
    ).toStrictEqual([]);
  });
});

describe(listCodexThreadRepliers, () => {
  it("names each person whose permission decides, once", () => {
    expect(
      listCodexThreadRepliers(
        [
          threadBy(CODEX, MAINTAINER, CODERABBIT, null),
          threadBy(CODEX, OUTSIDER, MAINTAINER),
        ],
        "ykzts"
      )
    ).toStrictEqual(["yykamei", "outsider"]);
  });

  it("names nobody for threads that are settled without", () => {
    expect(
      listCodexThreadRepliers(
        [
          threadBy(CODEX, OUTSIDER, AUTHOR),
          threadBy(CODEX, MAINTAINER, CODEX),
          threadBy(AUTHOR, MAINTAINER),
          { ...threadBy(CODEX, MAINTAINER), isResolved: true },
        ],
        "ykzts"
      )
    ).toStrictEqual([]);
  });
});
