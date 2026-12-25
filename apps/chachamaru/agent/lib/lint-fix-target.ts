import { isChannel } from "eve/channels";
import type { InstrumentationChannel } from "eve/channels";

import githubWebhooks from "#agent/channels/github-webhooks.ts";
import type { LintFixSessionTarget } from "#jobs/lint-fix-session.ts";

/**
 * What the lint fix of a session works on; `undefined` for any other
 * session, such as a maintainer's in the terminal UI.
 */
export const lintFixTargetOf = ({
  channel,
}: {
  channel: InstrumentationChannel;
}): LintFixSessionTarget | undefined =>
  isChannel(channel, githubWebhooks)
    ? (channel.metadata.lintFix ?? undefined)
    : undefined;
