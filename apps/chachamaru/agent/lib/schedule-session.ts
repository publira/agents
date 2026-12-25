import type { ScheduleHandlerArgs } from "eve/schedules";

import githubWebhooks from "#agent/channels/github-webhooks.ts";

import { SESSION_AUTH, SESSION_MESSAGES } from "./start-session.ts";
import type { SessionWork } from "./start-session.ts";

/** Starts a job's session from a schedule and returns the session's ID. */
export const startSessionFromSchedule = async (
  to: ScheduleHandlerArgs["to"],
  work: SessionWork
): Promise<string> => {
  const { sessionId } = await to(githubWebhooks, { work }).send(
    SESSION_MESSAGES[work.job],
    { auth: SESSION_AUTH }
  );

  return sessionId;
};
