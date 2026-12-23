import { defineSchedule } from "eve/schedules";

import { createModelIssueClassifier } from "#ai/issue-classifier.ts";
import { completeIssueMetadataEverywhere } from "#jobs/complete-issue-metadata.ts";
import { functionDeadline } from "#runtime/function-deadline.ts";
import { getGitHubApp } from "#runtime/github-app.ts";
import { log, withFields } from "#runtime/log.ts";
import { readSettings } from "#runtime/settings.ts";

// Completes the metadata of the open issues that lack a type, a milestone, or
// a value for a field that applies to them, in the repositories the App is
// installed on. The webhook handler completes an issue when it is opened;
// this catches up on a delivery that failed, which GitHub does not retry, and
// on the issues from before. Each run evaluates a limited number of issues,
// and the next goes on from there.
export default defineSchedule({
  // Every 6 hours, at minute 15: `RECONCILIATION_INTERVAL_MS`.
  cron: "15 */6 * * *",
  async run() {
    // The function started with the run, as far as the bot can tell.
    const deadline = functionDeadline();

    const scheduleLog = withFields(log, {
      schedule: "complete-issue-metadata",
    });

    const app = getGitHubApp();

    if (app === undefined) {
      scheduleLog("warn", "Schedule skipped: the GitHub App is not configured");

      return;
    }

    const { dryRun } = readSettings(scheduleLog);

    scheduleLog("info", "Schedule started", { dryRun });
    await completeIssueMetadataEverywhere({
      classifier: createModelIssueClassifier(),
      log: scheduleLog,
      app,
      deadline,
      dryRun,
    });
  },
});
