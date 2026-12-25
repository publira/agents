import { z } from "zod";

import {
  clearWaitingForReleaseLabels,
  summarizeWaitingForReleaseIssueResult,
} from "#jobs/clear-waiting-for-release-labels.ts";
import { loggableFailure, withFields } from "#runtime/log.ts";
import { readSettings } from "#runtime/settings.ts";

import { defineWebhookHandler } from "./receive-webhook.ts";
import type { SelectiveWebhookHandler } from "./receive-webhook.ts";

const releaseEvent = z.object({
  action: z.string(),
  installation: z.object({ id: z.number() }),
  release: z.object({
    html_url: z.string(),
    prerelease: z.boolean(),
    tag_name: z.string(),
  }),
  repository: z.object({
    default_branch: z.string(),
    name: z.string(),
    owner: z.object({ login: z.string() }),
  }),
});

export interface ReleaseHandlerOptions {
  clear: typeof clearWaitingForReleaseLabels;
  /** Reads the settings for each delivery. */
  readSettings: typeof readSettings;
}

/**
 * The handler that takes `waiting-for-release` off a repository's Issues
 * whose prerequisite a release it published carries, by event name. A
 * prerelease is published too, but leaves the label: a release has to keep
 * working beside the release before it, prereleases aside. A failure of the
 * job, or of any issue in it, is logged and passed on. Tests replace the job.
 */
export const createReleaseHandlers = ({
  clear = clearWaitingForReleaseLabels,
  readSettings: read = readSettings,
}: Partial<ReleaseHandlerOptions> = {}): Record<
  "release",
  SelectiveWebhookHandler
> => ({
  release: defineWebhookHandler(releaseEvent, async (payload, { app, log }) => {
    if (payload.action !== "published") {
      return;
    }

    const { dryRun } = read(log);
    const owner = payload.repository.owner.login;
    const repo = payload.repository.name;

    const jobLog = withFields(log, {
      installation: payload.installation.id,
      job: "clear-waiting-for-release-labels",
      release: payload.release.tag_name,
      dryRun,
      owner,
      repo,
    });

    if (payload.release.prerelease) {
      jobLog("info", "Release skipped", {
        modelInvoked: false,
        reason: "the release is a prerelease",
        status: "left",
      });

      return;
    }

    let evaluated: number;
    let failed: number;

    try {
      const { issues, taggedSha } = await clear({
        author: await app.getBotLogin(),
        defaultBranch: payload.repository.default_branch,
        octokit: await app.getInstallationOctokit(payload.installation.id),
        release: {
          tag: payload.release.tag_name,
          url: payload.release.html_url,
        },
        dryRun,
        owner,
        repo,
      });

      for (const result of issues) {
        jobLog(
          result.status === "failed" ? "error" : "info",
          result.status === "failed"
            ? "Waiting-for-release label evaluation failed"
            : "Waiting-for-release label evaluated",
          { ...summarizeWaitingForReleaseIssueResult(result), taggedSha }
        );
      }

      jobLog("info", "Release evaluated", {
        issues: issues.length,
        modelInvoked: false,
        taggedSha,
      });

      evaluated = issues.length;
      failed = issues.filter(({ status }) => status === "failed").length;
    } catch (error) {
      jobLog("error", "Release evaluation failed", {
        ...loggableFailure.safeParse(error).data,
        modelInvoked: false,
      });

      throw error;
    }

    if (failed > 0) {
      // The next run leaves the issues that are done as they are.
      throw new Error(
        `Waiting-for-release label evaluation failed for ${failed} of ${evaluated} issues`
      );
    }
  }),
});
