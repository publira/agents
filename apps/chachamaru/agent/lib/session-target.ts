import { isChannel } from "eve/channels";
import type { InstrumentationChannel } from "eve/channels";

import githubWebhooks from "#agent/channels/github-webhooks.ts";
import type { LintFixSessionTarget } from "#jobs/lint-fix-session.ts";

import type { SessionWork } from "./start-session.ts";

interface SessionOrigin {
  channel: InstrumentationChannel;
}

/**
 * What a session of one of the bot's jobs is for; `undefined` for any other
 * session, such as a maintainer's in the terminal UI.
 */
export const workOf = ({ channel }: SessionOrigin): SessionWork | undefined =>
  isChannel(channel, githubWebhooks)
    ? (channel.metadata.work ?? undefined)
    : undefined;

/** What the lint fix of a session works on; `undefined` for any other. */
export const lintFixTargetOf = (
  origin: SessionOrigin
): LintFixSessionTarget | undefined => {
  const work = workOf(origin);

  return work?.job === "lint-fix" ? work.target : undefined;
};
