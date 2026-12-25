import { defineSchedule } from "eve/schedules";

import { startSessionFromSchedule } from "#agent/lib/schedule-session.ts";
import { startSkillsUpdatesEverywhere } from "#jobs/update-agent-skills.ts";
import { getGitHubApp } from "#runtime/github-app.ts";
import { log, withFields } from "#runtime/log.ts";
import { readSettings } from "#runtime/settings.ts";

// Opens a pull request in each repository the App is installed on that has
// a skills-lock.json, with the updates to its vendored agent skills. The
// update runs in a session for each repository, which calls no model.
export default defineSchedule({
  // Weekly on Monday at 00:00 UTC, 09:00 in Japan.
  cron: "0 0 * * 1",
  async run({ to }) {
    const scheduleLog = withFields(log, { schedule: "update-agent-skills" });
    const app = getGitHubApp();

    if (app === undefined) {
      scheduleLog("warn", "Schedule skipped: the GitHub App is not configured");

      return;
    }

    const { dryRun } = readSettings(scheduleLog);

    scheduleLog("info", "Schedule started", { dryRun });
    await startSkillsUpdatesEverywhere({
      app,
      dryRun,
      log: scheduleLog,
      start: (target) =>
        startSessionFromSchedule(to, { job: "skills-update", target }),
    });
  },
});
