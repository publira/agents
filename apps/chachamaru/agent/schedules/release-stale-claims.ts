import { defineSchedule } from "eve/schedules";

import { releaseStaleClaimsEverywhere } from "#jobs/release-stale-claims.ts";
import { functionDeadline } from "#runtime/function-deadline.ts";
import { getGitHubApp } from "#runtime/github-app.ts";
import { log, withFields } from "#runtime/log.ts";
import { readSettings } from "#runtime/settings.ts";

// Asks the assignees of the issues that are In progress without any activity
// whether they still work on them, and releases those nobody answered for, in
// the repositories the App is installed on. Each run evaluates a limited
// number of issues. No model takes part in it.
export default defineSchedule({
  // Daily at 01:00 UTC, 10:00 in Japan.
  cron: "0 1 * * *",
  async run() {
    // The function started with the run, as far as the bot can tell.
    const deadline = functionDeadline();
    const scheduleLog = withFields(log, { schedule: "release-stale-claims" });
    const app = getGitHubApp();

    if (app === undefined) {
      scheduleLog("warn", "Schedule skipped: the GitHub App is not configured");

      return;
    }

    const { dryRun } = readSettings(scheduleLog);

    scheduleLog("info", "Schedule started", { dryRun });
    await releaseStaleClaimsEverywhere({
      log: scheduleLog,
      app,
      deadline,
      dryRun,
    });
  },
});
