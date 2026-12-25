import { z } from "zod";

import { createModelIssueClassifier } from "#ai/issue-classifier.ts";
import {
  completeIssueMetadata,
  logCompleteIssueMetadataResult,
} from "#jobs/complete-issue-metadata.ts";
import type { IssueClassifier } from "#jobs/complete-issue-metadata.ts";
import { loggableFailure, withFields } from "#runtime/log.ts";
import { readSettings } from "#runtime/settings.ts";

import { defineWebhookHandler } from "./receive-webhook.ts";
import type { SelectiveWebhookHandler } from "./receive-webhook.ts";

const issuesEvent = z.object({
  action: z.string(),
  installation: z.object({ id: z.number() }),
  issue: z.object({ number: z.number() }),
  repository: z.object({
    name: z.string(),
    owner: z.object({ login: z.string() }),
  }),
});

export interface OpenedIssueHandlerOptions {
  classifier: IssueClassifier;
  complete: typeof completeIssueMetadata;
  /** Reads the settings for each delivery. */
  readSettings: typeof readSettings;
}

/**
 * The handler that completes the metadata of an issue once it is opened, by
 * event name. An issue transferred into a repository is opened there too.
 * A failure of the job is logged and passed on; the reconciliation takes up
 * a delivery that is missed, and an issue whose metadata stayed incomplete.
 * Tests replace the job.
 */
export const createOpenedIssueHandlers = ({
  classifier = createModelIssueClassifier(),
  complete = completeIssueMetadata,
  readSettings: read = readSettings,
}: Partial<OpenedIssueHandlerOptions> = {}): Record<
  "issues",
  SelectiveWebhookHandler
> => ({
  issues: defineWebhookHandler(issuesEvent, async (payload, { app, log }) => {
    if (payload.action !== "opened") {
      return;
    }

    const { dryRun } = read(log);
    const owner = payload.repository.owner.login;
    const repo = payload.repository.name;

    const jobLog = withFields(log, {
      installation: payload.installation.id,
      issue: payload.issue.number,
      job: "complete-issue-metadata",
      dryRun,
      owner,
      repo,
    });

    try {
      logCompleteIssueMetadataResult(
        jobLog,
        await complete({
          askOptional: true,
          issueNumber: payload.issue.number,
          octokit: await app.getInstallationOctokit(payload.installation.id),
          classifier,
          dryRun,
          owner,
          repo,
        })
      );
    } catch (error) {
      jobLog(
        "error",
        "Issue metadata completion failed",
        loggableFailure.safeParse(error).data
      );

      throw error;
    }
  }),
});
