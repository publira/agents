import { getParentIssue, issueLocationOf } from "@publira/github";
import type { IssueLocation, Octokit, RepositoryName } from "@publira/github";
import { isIssueStarted } from "@publira/maintenance-policies";
import { z } from "zod";

import {
  closeCompletedParentIssue,
  summarizeCloseCompletedParentIssueResult,
} from "#jobs/close-completed-parent-issue.ts";
import {
  startParentIssue,
  summarizeStartParentIssueResult,
} from "#jobs/start-parent-issue.ts";
import { loggableFailure, withFields } from "#runtime/log.ts";
import type { LogFields } from "#runtime/log.ts";
import { readSettings } from "#runtime/settings.ts";

import { defineWebhookHandler } from "./receive-webhook.ts";
import type {
  SelectiveWebhookHandler,
  WebhookContext,
} from "./receive-webhook.ts";

const repository = z.object({
  name: z.string(),
  owner: z.object({ login: z.string() }),
});

const status = z
  .object({ category: z.string() })
  .nullish()
  .transform((value) => value ?? null);

const issue = z.object({
  number: z.number(),
  repository_url: z.string(),
  // Issue statuses are in public preview, and absent where a repository has
  // none.
  status,
});

const issuesEvent = z.object({
  action: z.string(),
  installation: z.object({ id: z.number() }),
  issue,
  /** The status the issue changed to, on `status_changed`. */
  status,
});

const subIssuesEvent = z.object({
  action: z.string(),
  installation: z.object({ id: z.number() }),
  parent_issue: issue,
  repository: repository.optional(),
  sub_issue: issue,
});

const formatIssue = ({ owner, repo, issueNumber }: IssueLocation) =>
  `${owner}/${repo}#${issueNumber}`;

// GitHub's answer when the App is not installed on a repository.
const notInstalled = z.object({ status: z.literal(404) });

export interface ParentIssueHandlerOptions {
  close: typeof closeCompletedParentIssue;
  start: typeof startParentIssue;
  /** Reads the settings for each delivery. */
  readSettings: typeof readSettings;
}

/** A job that evaluates a parent issue, and the fields of its result. */
interface ParentIssueJob {
  name: string;
  run: (options: {
    app: WebhookContext["app"];
    octokit: Octokit;
    parent: IssueLocation;
    dryRun: boolean;
  }) => Promise<LogFields>;
}

/**
 * The handlers that keep an issue in step with its sub-issues, by event name:
 * they close it as completed once all of its sub-issues are closed, and move
 * it to In progress once any of them is started.
 *
 * - `issues` evaluates the parent of an issue that was closed, for the close,
 *   and of one whose status changed to started or done, for the start. The
 *   bot's own close or status change of a parent is delivered too, so its
 *   parent is evaluated in turn.
 * - `sub_issues` evaluates a parent whose sub-issue was removed, which may
 *   have been the last one open, and one that got a sub-issue already started.
 *
 * A failure of a job is logged and passed on. Tests replace the jobs.
 */
export const createParentIssueHandlers = ({
  close = closeCompletedParentIssue,
  start = startParentIssue,
  readSettings: read = readSettings,
}: Partial<ParentIssueHandlerOptions> = {}): Record<
  "issues" | "sub_issues",
  SelectiveWebhookHandler
> => {
  const closeJob: ParentIssueJob = {
    name: "close-completed-parent-issue",
    run: async ({ app, octokit, parent, dryRun }) =>
      summarizeCloseCompletedParentIssueResult(
        await close({
          ...parent,
          author: await app.getBotLogin(),
          dryRun,
          octokit,
        })
      ),
  };

  const startJob: ParentIssueJob = {
    name: "start-parent-issue",
    run: async ({ app, octokit, parent, dryRun }) => {
      const result = await start({ ...parent, dryRun, octokit });

      // The status write reopens a parent that a concurrent delivery closed
      // since the start read it, so the close is evaluated again. It is
      // evaluated whatever the start did, so that a redelivery, which finds
      // the parent already started, still closes one that a failed
      // evaluation left reopened.
      const closed = await close({
        ...parent,
        author: await app.getBotLogin(),
        dryRun,
        octokit,
      });

      return {
        ...summarizeStartParentIssueResult(result),
        closeStatus: closed.status,
      };
    },
  };

  /** The job an `issues` event calls for, if any. */
  const issuesJob = ({
    action,
    issue: changed,
    status: changedTo,
  }: z.infer<typeof issuesEvent>): ParentIssueJob | undefined => {
    if (action === "closed") {
      return closeJob;
    }

    return action === "status_changed" &&
      isIssueStarted(changedTo ?? changed.status)
      ? startJob
      : undefined;
  };

  /** The job a `sub_issues` event calls for, if any. */
  const subIssuesJob = ({
    action,
    sub_issue: subIssue,
  }: z.infer<typeof subIssuesEvent>): ParentIssueJob | undefined => {
    if (action === "sub_issue_removed") {
      return closeJob;
    }

    return action === "sub_issue_added" && isIssueStarted(subIssue.status)
      ? startJob
      : undefined;
  };

  const evaluate = async (
    job: ParentIssueJob,
    {
      dryRun,
      installationId,
      deliveredTo,
      parent,
      subIssue,
    }: {
      dryRun: boolean;
      installationId: number;
      /** Where the event was delivered, which the installation covers. */
      deliveredTo: RepositoryName;
      parent: IssueLocation;
      subIssue: IssueLocation;
    },
    { app, log }: WebhookContext
  ) => {
    const jobLog = withFields(log, {
      dryRun,
      installation: installationId,
      issue: parent.issueNumber,
      job: job.name,
      owner: parent.owner,
      repo: parent.repo,
      subIssue: formatIssue(subIssue),
    });

    try {
      let octokit: Octokit;

      if (
        parent.owner === deliveredTo.owner &&
        parent.repo === deliveredTo.repo
      ) {
        octokit = await app.getInstallationOctokit(installationId);
      } else {
        try {
          octokit = await app.getRepositoryOctokit(parent);
        } catch (error) {
          if (!notInstalled.safeParse(error).success) {
            throw error;
          }

          jobLog(
            "info",
            "Parent issue left: the App is not installed on its repository",
            { modelInvoked: false, status: "left" }
          );

          return;
        }
      }

      jobLog(
        "info",
        "Parent issue evaluated",
        await job.run({ app, dryRun, octokit, parent })
      );
    } catch (error) {
      jobLog(
        "error",
        "Parent issue evaluation failed",
        loggableFailure.safeParse(error).data
      );

      throw error;
    }
  };

  return {
    issues: defineWebhookHandler(issuesEvent, async (payload, context) => {
      const job = issuesJob(payload);

      if (job === undefined) {
        return;
      }

      const { dryRun } = read(context.log);
      const subIssue = issueLocationOf(payload.issue);

      const parent = await getParentIssue(
        await context.app.getInstallationOctokit(payload.installation.id),
        subIssue
      );

      if (parent === undefined) {
        return;
      }

      await evaluate(
        job,
        {
          deliveredTo: subIssue,
          installationId: payload.installation.id,
          dryRun,
          parent,
          subIssue,
        },
        context
      );
    }),

    sub_issues: defineWebhookHandler(
      subIssuesEvent,
      async (payload, context) => {
        const job = subIssuesJob(payload);

        if (job === undefined) {
          return;
        }

        const { dryRun } = read(context.log);
        const parent = issueLocationOf(payload.parent_issue);

        await evaluate(
          job,
          {
            deliveredTo:
              payload.repository === undefined
                ? parent
                : {
                    owner: payload.repository.owner.login,
                    repo: payload.repository.name,
                  },
            installationId: payload.installation.id,
            subIssue: issueLocationOf(payload.sub_issue),
            dryRun,
            parent,
          },
          context
        );
      }
    ),
  };
};
