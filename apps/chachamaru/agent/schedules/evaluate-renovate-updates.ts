import { defineSchedule } from "eve/schedules";

import githubWebhooks from "#agent/channels/github-webhooks.ts";
import { LINT_FIX_AUTH, LINT_FIX_MESSAGE } from "#agent/lib/lint-fix/start.ts";
import { evaluateRenovateUpdatesEverywhere } from "#jobs/evaluate-renovate-update.ts";
import { functionDeadline } from "#runtime/function-deadline.ts";
import { getGitHubApp } from "#runtime/github-app.ts";
import { log, withFields } from "#runtime/log.ts";
import { readSettings } from "#runtime/settings.ts";
import {
  createVercelSandboxRunner,
  limitSandboxesToDeadline,
} from "#sandbox/runner.ts";

// Evaluates every open Renovate pull request in the repositories the App is
// installed on: syncs their Dev Container lock files, regenerates their
// generated output in a Vercel Sandbox, starts the lint fix of those whose
// checks failed, in a session each, approves the equivalent updates, and auto-merges them, as the settings
// allow. The webhook handlers evaluate them as they change; this catches up
// on a delivery that failed, which GitHub does not retry, and takes back an
// auto-merge that a new head or turning auto-merge off made stale. No model
// takes part in approval or auto-merge.
export default defineSchedule({
  // Hourly, at minute 30.
  cron: "30 * * * *",
  async run({ to }) {
    // The function started with the run, as far as the bot can tell.
    const deadline = functionDeadline();

    const scheduleLog = withFields(log, {
      schedule: "evaluate-renovate-updates",
    });

    const app = getGitHubApp();

    if (app === undefined) {
      scheduleLog("warn", "Schedule skipped: the GitHub App is not configured");

      return;
    }

    const settings = readSettings(scheduleLog);
    scheduleLog("info", "Schedule started", { ...settings });
    await evaluateRenovateUpdatesEverywhere({
      log: scheduleLog,
      // A sandbox that would outlive the function is left to the next run.
      sandbox: limitSandboxesToDeadline(
        createVercelSandboxRunner({ log: scheduleLog }),
        deadline
      ),
      async startLintFix(target) {
        const { sessionId } = await to(githubWebhooks, target).send(
          LINT_FIX_MESSAGE,
          { auth: LINT_FIX_AUTH }
        );

        return sessionId;
      },
      app,
      settings,
    });
  },
});
