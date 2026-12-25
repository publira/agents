import { defineDynamic, defineInstructions } from "eve/instructions";

import { lintFixTargetOf } from "#agent/lib/lint-fix-target.ts";
import { LINT_FINDINGS_INSTRUCTIONS } from "#ai/lint-findings.ts";

const instructions = defineInstructions({
  content: LINT_FINDINGS_INSTRUCTIONS,
});

export default defineDynamic((ctx) =>
  lintFixTargetOf(ctx) === undefined ? null : instructions
);
