import { defineAgent } from "eve";

import {
  LINT_FINDINGS_MODEL,
  LINT_FINDINGS_REASONING,
  MODEL_PROVIDER_OPTIONS,
} from "#ai/models.ts";

export default defineAgent({
  // The agent has the tools under `agent/tools/` only, each for the sessions
  // of the channel it is for: no web or subagent tools.
  defaultTools: false,
  model: LINT_FINDINGS_MODEL,
  modelOptions: { providerOptions: MODEL_PROVIDER_OPTIONS },
  reasoning: LINT_FINDINGS_REASONING,
});
