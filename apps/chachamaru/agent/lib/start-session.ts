import { emptySessionView, foldEvents, turns } from "eve/events";
import type { ReceivedEvent } from "eve/events";

import type {
  RegenerationHead,
  RegenerationSessionTarget,
} from "#jobs/evaluate-renovate-update.ts";
import type { LintFixSessionTarget } from "#jobs/lint-fix-session.ts";
import type { SkillsUpdateSessionTarget } from "#jobs/update-agent-skills.ts";
import { FUNCTION_DURATION_MS } from "#runtime/function-deadline.ts";

/** The jobs that run in a session of their own, and what each works on. */
export interface SessionTargets {
  "lint-fix": LintFixSessionTarget;
  regeneration: RegenerationSessionTarget;
  "skills-update": SkillsUpdateSessionTarget;
}

/** What one session is for, as JSON. */
export type SessionWork = {
  [Job in keyof SessionTargets]: { job: Job; target: SessionTargets[Job] };
}[keyof SessionTargets];

/** What the App's sessions are for, as the channel's state and metadata. */
export interface GitHubSessionState {
  work: SessionWork | null;
}

/** The message that starts a job's session. */
export const SESSION_MESSAGES: Readonly<Record<keyof SessionTargets, string>> =
  {
    "lint-fix": "Fix the lint findings.",
    regeneration: "Regenerate the generated output.",
    "skills-update": "Update the agent skills.",
  };

/** What starts a session: the bot itself. */
export const SESSION_AUTH = {
  attributes: {},
  authenticator: "app",
  principalId: "chachamaru",
  principalType: "runtime",
};

/** The session that an address leads to. */
interface AddressedSession {
  stream: (options: { follow: false }) => AsyncIterable<ReceivedEvent>;
  end: (options: { reason: string }) => Promise<object>;
}

type ResolveSession = (
  address: string
) => Promise<AddressedSession | undefined>;

/** What starting a session takes of the channel, a route's or `receive`'s. */
interface SessionChannel<TDelivery> {
  from: (address: string) => {
    send: (
      message: string,
      options: {
        auth: typeof SESSION_AUTH;
        idempotencyKey: string;
        state: GitHubSessionState;
      }
    ) => Promise<TDelivery>;
  };
  resolveSession: ResolveSession;
}

const headAddress = (
  job: "lint-fix" | "regeneration",
  { headSha, owner, pullNumber, repo }: RegenerationHead
) => `${job}:${owner}/${repo}#${pullNumber}@${headSha}`;

/** Where the session of a job is found; one runs at a time for each. */
const addressOf = (work: SessionWork) =>
  work.job === "skills-update"
    ? `${work.job}:${work.target.owner}/${work.target.repo}`
    : headAddress(work.job, work.target);

/**
 * Whether a session outlived its turn. The hooks under `agent/hooks/` end a
 * session once its job is done, and eve does not run a hook again when the
 * function stopped in the middle of it. No function still runs the hook once
 * the longest one could have ended.
 */
const isAbandoned = async (session: AddressedSession) => {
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
 * Starts a job in a session of its own, which the job's hook in
 * `agent/hooks/` drives. While that session runs, eve ignores another start
 * for the same address, such as of a redelivered event or the sweep's. One
 * that an interruption left behind is ended first, or it would keep the job
 * from ever running there again.
 */
export const startSession = async <TDelivery>(
  { from, resolveSession }: SessionChannel<TDelivery>,
  work: SessionWork
): Promise<TDelivery> => {
  const address = addressOf(work);
  const session = await resolveSession(address);

  if (session !== undefined && (await isAbandoned(session))) {
    await session.end({ reason: "The job was interrupted." });
  }

  return from(address).send(SESSION_MESSAGES[work.job], {
    auth: SESSION_AUTH,
    idempotencyKey: address,
    state: { work },
  });
};

/** Whether a session regenerates a head's generated output now. */
export const isRegenerating = async (
  resolveSession: ResolveSession,
  head: RegenerationHead
): Promise<boolean> => {
  const session = await resolveSession(headAddress("regeneration", head));

  return session !== undefined && !(await isAbandoned(session));
};
