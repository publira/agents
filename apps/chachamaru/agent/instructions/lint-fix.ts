import { defineDynamic, defineInstructions } from "eve/instructions";

import { LINT_FINDINGS_INSTRUCTIONS } from "#ai/lint-findings.ts";

import { lintFixTargetOf } from "../lib/lint-fix-target.ts";

const instructions = defineInstructions({
  content: LINT_FINDINGS_INSTRUCTIONS,
});

export default defineDynamic((ctx) =>
  lintFixTargetOf(ctx) === undefined ? null : instructions
);
