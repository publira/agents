import { defineSchedule } from "eve/schedules";

import { cleanupInactiveBranchesEverywhere } from "#jobs/cleanup-inactive-branches.ts";
import { FUNCTION_DURATION_MS } from "#runtime/function-deadline.ts";
import { getGitHubApp } from "#runtime/github-app.ts";
import { log, withFields } from "#runtime/log.ts";
import { readBranchCleanupEnabled, readSettings } from "#runtime/settings.ts";

export default defineSchedule({
  // Daily at 02:30 UTC.
  cron: "30 2 * * *",
  async run() {
    const now = Date.now();
    const signal = AbortSignal.timeout(FUNCTION_DURATION_MS - 60_000);

    const scheduleLog = withFields(log, {
      schedule: "cleanup-inactive-branches",
    });

    if (!readBranchCleanupEnabled(scheduleLog)) {
      scheduleLog("info", "Schedule skipped: branch cleanup is disabled");

      return;
    }

    const app = getGitHubApp();

    if (app === undefined) {
      scheduleLog("warn", "Schedule skipped: the GitHub App is not configured");

      return;
    }

    const { dryRun } = readSettings(scheduleLog);
    await cleanupInactiveBranchesEverywhere({
      app,
      dryRun,
      now,
      signal,
      log: scheduleLog,
    });
  },
});
