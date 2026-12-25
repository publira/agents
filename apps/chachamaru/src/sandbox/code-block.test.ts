import { describe, expect, it } from "vitest";

import { codeSpan } from "./code-block.ts";

describe(codeSpan, () => {
  it.each([
    ["failed: Test", "`failed: Test`"],
    ["@ykzts\n  **bold**", "`@ykzts **bold**`"],
    ["a `b` ``c``", "``` a `b` ``c`` ```"],
  ])("shows %j as code on one line", (text, span) => {
    expect(codeSpan(text)).toBe(span);
  });
});
