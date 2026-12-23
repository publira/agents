// The AI Gateway model IDs the bot uses, all of them here. On Vercel, AI
// Gateway authenticates the deployment through its OIDC token; elsewhere it
// needs AI_GATEWAY_API_KEY, or `eve dev` asks for a connection.
//
// The models are Anthropic's, which AI Gateway calls with the Anthropic API
// key the team registered as its own (BYOK), so that the API credits of that
// key's Console organization pay for them.
//
// Each model has a reasoning effort beside it, because the default differs
// between model versions: a new version would otherwise change how much the
// jobs think.

/**
 * The model every job uses unless it needs another one, and the only place
 * that names its version.
 */
export const BASE_MODEL = "anthropic/claude-sonnet-5.6";

/**
 * The agent's model, which also chooses the lines of the
 * `minimumReleaseAgeExclude` block the fixed rules cannot sort out, so it
 * needs structured output too. Both are small tasks.
 */
export const AGENT_MODEL = BASE_MODEL;
export const AGENT_REASONING = "medium";

/**
 * The model that fixes the lint findings the automatic fix leaves: many
 * small, bounded coding tasks, each within the time a sandbox has left, and
 * checked by the job afterwards. A fix the check refuses leaves the work to
 * a maintainer, so it gets more effort than the single answers.
 */
export const LINT_FINDINGS_MODEL = BASE_MODEL;
export const LINT_FINDINGS_REASONING = "high";

/**
 * The model that proposes an issue's missing metadata: one call for each
 * issue, choosing from the options GitHub defines, which the job checks
 * afterwards.
 */
export const ISSUE_METADATA_MODEL = BASE_MODEL;
export const ISSUE_METADATA_REASONING = "medium";

/**
 * The provider options of every call to these models. AI Gateway serves
 * Anthropic's models through other providers too, such as Amazon Bedrock and
 * Google Vertex AI, on Vercel's credentials; only a request Anthropic itself
 * serves uses the team's key, so the gateway may route to no other provider.
 */
export const MODEL_PROVIDER_OPTIONS = {
  gateway: { only: ["anthropic"] },
};
