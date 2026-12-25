import { defineDynamic, defineInstructions } from "eve/instructions";

import { lintFixState } from "#agent/lib/lint-fix/state.ts";

// What the job found, which comes from the repository's files and tools, so
// the model gets it as a user's message and not as the bot's instructions.
export default defineDynamic(() => {
  const { attempt } = lintFixState.get();

  return attempt === undefined
    ? null
    : defineInstructions({ content: attempt.prompt, role: "user" });
});
