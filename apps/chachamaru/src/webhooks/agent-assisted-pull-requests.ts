import type { Octokit } from "@publira/github";
import { z } from "zod";

import {
  approveOnCodexReview,
  summarizeApproveOnCodexReviewResult,
} from "#jobs/approve-on-codex-review.ts";
import {
  labelAgentAssistedPullRequest,
  summarizeLabelAgentAssistedPullRequestResult,
} from "#jobs/label-agent-assisted-pull-request.ts";
import { readAgentAssistedPullRequest } from "#jobs/read-agent-assisted-pull-request.ts";
import type { AgentAssistedPullRequest } from "#jobs/read-agent-assisted-pull-request.ts";
import {
  reviewAgentDisclosures,
  summarizeReviewAgentDisclosuresResult,
} from "#jobs/review-agent-disclosures.ts";
import { loggableFailure, withFields } from "#runtime/log.ts";
import type { LogFields } from "#runtime/log.ts";
import { readSettings } from "#runtime/settings.ts";

import { defineWebhookHandler } from "./receive-webhook.ts";
import type { SelectiveWebhookHandler } from "./receive-webhook.ts";

const pullRequestEvent = z.object({
  action: z.string(),
  // Only on `edited`: what the edit changed. Whether the body is among it is
  // all the handler reads, so the earlier body it holds is dropped.
  changes: z.object({ body: z.object({}).optional() }).optional(),
  installation: z.object({ id: z.number() }),
  pull_request: z.object({ number: z.number() }),
  repository: z.object({
    name: z.string(),
    owner: z.object({ login: z.string() }),
  }),
});

// The actions after which the commits or the draft state may have changed.
// The jobs read whether the pull request is a draft, and leave one alone.
const LABELLED_ACTIONS = new Set(["opened", "ready_for_review", "synchronize"]);

const isReviewed = ({
  action,
  changes,
}: z.infer<typeof pullRequestEvent>): boolean =>
  LABELLED_ACTIONS.has(action) ||
  action === "reopened" ||
  (action === "edited" && changes?.body !== undefined);

export interface AgentAssistedPullRequestHandlerOptions {
  approve: typeof approveOnCodexReview;
  label: typeof labelAgentAssistedPullRequest;
  read: typeof readAgentAssistedPullRequest;
  review: typeof reviewAgentDisclosures;
  /** Reads the settings for each delivery. */
  readSettings: typeof readSettings;
}

/**
 * The handler for the pull requests whose commits disclose an agent, by event
 * name. It labels one `ai-assisted`, and takes the label off when its commits
 * no longer disclose an agent. Then it requests changes while the body does
 * not end with the disclosures of the commits. Both jobs decide from one read
 * of the pull request. Last, it looks again at Codex's code review, whose
 * clean result may have waited for the disclosures or for the pull request to
 * leave the draft state; it does so in this handler because the bot has to
 * dismiss its request for changes first. Each job runs whether or not another
 * fails, and the first failure is passed on once they are done. Tests replace
 * the jobs.
 */
export const createAgentAssistedPullRequestHandlers = ({
  approve = approveOnCodexReview,
  label = labelAgentAssistedPullRequest,
  read = readAgentAssistedPullRequest,
  review = reviewAgentDisclosures,
  readSettings: readCurrentSettings = readSettings,
}: Partial<AgentAssistedPullRequestHandlerOptions> = {}): Record<
  "pull_request",
  SelectiveWebhookHandler
> => ({
  pull_request: defineWebhookHandler(
    pullRequestEvent,
    async (payload, { app, log }) => {
      if (!isReviewed(payload)) {
        return;
      }

      const { dryRun } = readCurrentSettings(log);

      const location = {
        owner: payload.repository.owner.login,
        pullNumber: payload.pull_request.number,
        repo: payload.repository.name,
      };

      const readShared = async () => {
        const octokit = await app.getInstallationOctokit(
          payload.installation.id
        );

        return { octokit, pullRequest: await read(octokit, location) };
      };

      let shared: ReturnType<typeof readShared> | undefined;
      const failures: unknown[] = [];

      const run = async (
        job: string,
        subject: string,
        evaluate: (context: {
          octokit: Octokit;
          pullRequest: AgentAssistedPullRequest;
        }) => Promise<LogFields>
      ) => {
        const jobLog = withFields(log, {
          dryRun,
          job,
          installation: payload.installation.id,
          owner: location.owner,
          pullRequest: location.pullNumber,
          repo: location.repo,
        });

        try {
          shared ??= readShared();
          const summary = await evaluate(await shared);
          // A failure to minimize the dismissed reviews leaves them dismissed,
          // and one to minimize the dismissed approvals or to resolve Codex's
          // threads leaves the new approval standing.
          jobLog(
            (summary.minimizeError ?? summary.resolveError) === undefined
              ? "info"
              : "warn",
            `${subject} evaluated`,
            summary
          );
        } catch (error) {
          jobLog("error", `${subject} evaluation failed`, {
            ...loggableFailure.safeParse(error).data,
            modelInvoked: false,
          });
          failures.push(error);
        }
      };

      if (LABELLED_ACTIONS.has(payload.action)) {
        await run(
          "label-agent-assisted-pull-request",
          "Agent assistance label",
          async (context) =>
            summarizeLabelAgentAssistedPullRequestResult(
              await label({ ...location, ...context, dryRun })
            )
        );
      }

      await run(
        "review-agent-disclosures",
        "Agent disclosures",
        async (context) =>
          summarizeReviewAgentDisclosuresResult(
            await review({
              ...location,
              ...context,
              dryRun,
              reviewer: await app.getBotLogin(),
            })
          )
      );

      await run(
        "approve-on-codex-review",
        "Codex review",
        async ({ octokit }) =>
          summarizeApproveOnCodexReviewResult(
            await approve({
              ...location,
              botLogin: await app.getBotLogin(),
              dryRun,
              octokit,
            })
          )
      );

      if (failures.length > 0) {
        throw failures[0];
      }
    }
  ),
});
