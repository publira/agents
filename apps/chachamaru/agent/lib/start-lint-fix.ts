import { emptySessionView, foldEvents, turns } from "eve/events";
import type { ReceivedEvent } from "eve/events";

import type { LintFixSessionTarget } from "#jobs/lint-fix-session.ts";
import { FUNCTION_DURATION_MS } from "#runtime/function-deadline.ts";

/** What the App's sessions are for, as the channel's state and metadata. */
export interface GitHubSessionState {
  /** What the lint fix of a session works on. */
  lintFix: LintFixSessionTarget | null;
}

/** The message that starts the lint fix, and what starts it: the bot itself. */
export const LINT_FIX_MESSAGE = "Fix the lint findings.";

export const LINT_FIX_AUTH = {
  attributes: {},
  authenticator: "app",
  principalId: "chachamaru",
  principalType: "runtime",
};

/** The session that a head's address leads to. */
interface LintFixSession {
  stream: (options: { follow: false }) => AsyncIterable<ReceivedEvent>;
  end: (options: { reason: string }) => Promise<object>;
}

/** What starting a session takes of the channel, a route's or `receive`'s. */
interface LintFixChannel<TDelivery> {
  from: (address: string) => {
    send: (
      message: string,
      options: {
        auth: typeof LINT_FIX_AUTH;
        idempotencyKey: string;
        state: GitHubSessionState;
      }
    ) => Promise<TDelivery>;
  };
  resolveSession: (address: string) => Promise<LintFixSession | undefined>;
}

/**
 * Whether a session outlived its turn. `agent/hooks/lint-fix.ts` ends the
 * session once it has settled the turn, and eve does not run that hook again
 * when the function stopped in the middle of it. No function still runs the
 * hook once the longest one could have ended.
 */
const isAbandoned = async (session: LintFixSession) => {
  let view = emptySessionView();

  for await (const event of session.stream({ follow: false })) {
    view = foldEvents(view, [event]);
  }

  const last = turns(view).at(-1);

  return (
    last?.status === "settled" &&
    last.endedAt !== undefined &&
    Date.now() - Date.parse(last.endedAt) > FUNCTION_DURATION_MS
  );
};

/**
 * Starts the lint fix of a head in a session of its own, which
 * `agent/hooks/lint-fix.ts` drives, and returns the session's ID. While that
 * session runs, eve ignores another start for the same head, such as of a
 * redelivered event or the sweep's. One that an interruption left behind is
 * ended first, or it would keep the head from ever being fixed.
 */
export const startLintFixSession = async <TDelivery>(
  { from, resolveSession }: LintFixChannel<TDelivery>,
  target: LintFixSessionTarget
): Promise<TDelivery> => {
  const { headSha, owner, pullNumber, repo } = target;
  const key = `lint-fix:${owner}/${repo}#${pullNumber}@${headSha}`;
  const session = await resolveSession(key);

  if (session !== undefined && (await isAbandoned(session))) {
    await session.end({ reason: "The lint fix was interrupted." });
  }

  return from(key).send(LINT_FIX_MESSAGE, {
    auth: LINT_FIX_AUTH,
    idempotencyKey: key,
    state: { lintFix: target },
  });
};
