import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";

import { createModelExclusionEditor } from "./exclusion-editor.ts";
import { EXCLUSION_EDITOR_REASONING } from "./models.ts";

// A made-up model ID: the calls go to a stand-in.
const MODEL = "provider/model";

const usage = {
  inputTokens: {
    cacheRead: undefined,
    cacheWrite: undefined,
    noCache: undefined,
    total: 1,
  },
  outputTokens: { reasoning: undefined, text: undefined, total: 1 },
};

describe(createModelExclusionEditor, () => {
  it("asks the model for the lines to delete", async () => {
    const model = new MockLanguageModelV4({
      doGenerate: {
        content: [{ text: '{"deleteLines":[2,3]}', type: "text" }],
        finishReason: { raw: "stop", unified: "stop" },
        response: { modelId: MODEL },
        warnings: [],
        usage,
      },
    });

    const editor = createModelExclusionEditor(model);

    await expect(
      editor({
        lines: [
          "minimumReleaseAgeExclude:",
          "  # The Next.js security release and the webpack fix it needs.",
          "  - next@16.3.8",
          "  - webpack@5.102.1",
        ],
        reason: "a comment describes entries of which only some are removed",
        selectors: ["next@16.3.8"],
      })
    ).resolves.toStrictEqual({
      lineNumbers: [2, 3],
      model: MODEL,
    });

    const sent = JSON.stringify(model.doGenerateCalls[0]?.prompt);

    expect(sent).toContain("- next@16.3.8");
    expect(sent).toContain("3:   - next@16.3.8");
    expect(sent).toContain("do not judge it");
    expect(model.doGenerateCalls[0]?.reasoning).toBe(
      EXCLUSION_EDITOR_REASONING
    );
  });

  it("rejects an answer that is not line numbers", async () => {
    const model = new MockLanguageModelV4({
      doGenerate: {
        content: [{ text: '{"deleteLines":["next@16.3.8"]}', type: "text" }],
        finishReason: { raw: "stop", unified: "stop" },
        warnings: [],
        usage,
      },
    });

    await expect(
      createModelExclusionEditor(model)({
        lines: ["minimumReleaseAgeExclude:", "  - next@16.3.8"],
        reason: "removing every entry leaves minimumReleaseAgeExclude empty",
        selectors: ["next@16.3.8"],
      })
    ).rejects.toThrow("No object generated");
  });

  it.each([
    ["with text that fits the schema", '{"deleteLines":[2]}'],
    ["with cut-off text", '{"deleteLines":[2'],
    ["without text", undefined],
  ])(
    "rejects a response whose schema was not enforced, %s",
    async (_, text) => {
      const model = new MockLanguageModelV4({
        doGenerate: {
          content: text === undefined ? [] : [{ text, type: "text" }],
          finishReason: { raw: "schema_enforcement_failed", unified: "error" },
          warnings: [],
          usage,
        },
      });

      await expect(
        createModelExclusionEditor(model)({
          lines: ["minimumReleaseAgeExclude:", "  - next@16.3.8"],
          reason: "removing every entry leaves minimumReleaseAgeExclude empty",
          selectors: ["next@16.3.8"],
        })
      ).rejects.toThrow(/did not finish its answer|No object generated/u);
    }
  );
});
