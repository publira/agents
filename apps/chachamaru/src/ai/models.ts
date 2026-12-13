// The AI Gateway model IDs the bot uses, all of them here. On Vercel, AI
// Gateway authenticates the deployment through its OIDC token; elsewhere it
// needs AI_GATEWAY_API_KEY, or `eve dev` asks for a connection.
//
// The models are Anthropic's, which AI Gateway calls with the Anthropic API
// key the team registered as its own (BYOK), so that the API credits of that
// key's Console organization pay for them.

/**
 * The agent's model, which also chooses the lines of the
 * `minimumReleaseAgeExclude` block the fixed rules cannot sort out, so it
 * needs structured output too.
 */
export const AGENT_MODEL = "anthropic/claude-opus-5.5";

/**
 * The model that fixes the lint findings the automatic fix leaves: many
 * small, bounded coding tasks, each within the time a sandbox has left, and
 * checked by the job afterwards. A faster model than the agent's does more
 * steps in that time.
 */
export const LINT_FINDINGS_MODEL = "anthropic/claude-sonnet-5.5";

/**
 * The provider options of every call to these models. AI Gateway serves
 * Anthropic's models through other providers too, such as Amazon Bedrock and
 * Google Vertex AI, on Vercel's credentials; only a request Anthropic itself
 * serves uses the team's key, so the gateway may route to no other provider.
 */
export const MODEL_PROVIDER_OPTIONS = {
  gateway: { only: ["anthropic"] },
};
