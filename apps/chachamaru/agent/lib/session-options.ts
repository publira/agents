import type { HookContext } from "eve/hooks";

import { environment } from "#agent/sandbox.ts";
import type { SessionOptions } from "#jobs/session-options.ts";
import { getGitHubApp } from "#runtime/github-app.ts";
import { log, withFields } from "#runtime/log.ts";
import { readSettings } from "#runtime/settings.ts";
import type { Settings } from "#runtime/settings.ts";
import { createSessionSandbox } from "#sandbox/session.ts";

/** What a hook hands the job of its session. */
export const sessionOptions = (
  ctx: HookContext
): SessionOptions & { settings: Settings } => {
  const sessionLog = withFields(log, { session: ctx.session.id });
  const settings = readSettings(sessionLog);

  return {
    app: getGitHubApp(),
    dryRun: settings.dryRun,
    log: sessionLog,
    openSandbox: async () =>
      createSessionSandbox(await ctx.getSandbox(environment)),
    settings,
  };
};
