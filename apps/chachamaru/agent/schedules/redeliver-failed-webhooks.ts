import { defineSchedule } from "eve/schedules";

import { redeliverFailedWebhooks } from "#jobs/redeliver-failed-webhooks.ts";
import { getGitHubApp } from "#runtime/github-app.ts";
import { log, withFields } from "#runtime/log.ts";
import { readSettings } from "#runtime/settings.ts";

// Asks GitHub to deliver again the webhook deliveries that it recorded as
// failed, which it does not do by itself. The webhook handlers check what is
// in place before they write, so a delivery made again is safe.
export default defineSchedule({
  // Hourly, at minute 45: `REDELIVERY_WINDOW_MS` covers three runs.
  cron: "45 * * * *",
  async run() {
    const scheduleLog = withFields(log, {
      schedule: "redeliver-failed-webhooks",
    });

    const app = getGitHubApp();

    if (app === undefined) {
      scheduleLog("warn", "Schedule skipped: the GitHub App is not configured");

      return;
    }

    const { dryRun } = readSettings(scheduleLog);

    scheduleLog("info", "Schedule started", { dryRun });
    await redeliverFailedWebhooks({
      log: scheduleLog,
      octokit: app.octokit,
      dryRun,
    });
  },
});
