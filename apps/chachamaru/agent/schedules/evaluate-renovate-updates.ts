import { defineSchedule } from "eve/schedules";

import { startSessionFromSchedule } from "#agent/lib/schedule-session.ts";
import { evaluateRenovateUpdatesEverywhere } from "#jobs/evaluate-renovate-update.ts";
import { getGitHubApp } from "#runtime/github-app.ts";
import { log, withFields } from "#runtime/log.ts";
import { readSettings } from "#runtime/settings.ts";

// Evaluates every open Renovate pull request in the repositories the App is
// installed on: syncs their Dev Container lock files, starts the regeneration
// of their generated output and the lint fix of those whose checks failed, in
// a session each, approves the equivalent updates, and auto-merges them, as
// the settings allow. The webhook handlers evaluate them as they change; this
// catches up on a delivery that failed, which GitHub does not retry, and takes
// back an auto-merge that a new head or turning auto-merge off made stale. No
// model takes part in approval or auto-merge.
export default defineSchedule({
  // Hourly, at minute 30.
  cron: "30 * * * *",
  async run({ to }) {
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
      regeneration: {
        start: (target) =>
          startSessionFromSchedule(to, { job: "regeneration", target }),
      },
      startLintFix: (target) =>
        startSessionFromSchedule(to, { job: "lint-fix", target }),
      app,
      settings,
    });
  },
});
