import type { Octokit } from "@publira/github";
import {
  evaluateParentIssueProgress,
  isParentIssueStartable,
} from "@publira/maintenance-policies";
import type { IssueStatus } from "@publira/maintenance-policies";
import { z } from "zod";

import type { LogFields } from "#runtime/log.ts";

/** The status a started parent is given, as the REST API names it. */
export const STARTED_PARENT_STATUS = "In progress";

export type StartParentIssueResult =
  | { status: "left"; reason: string }
  | { status: "would-start"; subIssues: number }
  | { status: "started"; subIssues: number };

export interface StartParentIssueOptions {
  octokit: Octokit;
  owner: string;
  repo: string;
  /** The issue to start, the parent of the sub-issues. */
  issueNumber: number;
  /** Decides without changing anything. */
  dryRun?: boolean;
}

// Octokit's types do not carry issue statuses yet, which are in public
// preview.
const withStatus = z.object({
  status: z
    .object({ category: z.string() })
    .nullish()
    .transform((status): IssueStatus => status ?? null),
});

/**
 * Moves an issue to In progress when `evaluateParentIssueProgress` finds one
 * of its sub-issues started. No model is asked.
 *
 * An issue that has left the backlog is left as it is, so a redelivered event
 * changes nothing. The bot's own change of a parent's status is delivered as
 * an event too, so the parent's parent is evaluated in turn.
 */
export const startParentIssue = async ({
  octokit,
  owner,
  repo,
  issueNumber,
  dryRun = false,
}: StartParentIssueOptions): Promise<StartParentIssueResult> => {
  const issue = { issue_number: issueNumber, owner, repo };
  const { data } = await octokit.rest.issues.get(issue);
  const { status } = withStatus.parse(data);

  // Listed only for an issue that can be started, whose verdict depends on
  // them.
  const listed = isParentIssueStartable({ state: data.state, status })
    ? await octokit.paginate(octokit.rest.issues.listSubIssues, {
        ...issue,
        per_page: 100,
      })
    : [];

  const subIssues = listed.map((subIssue) => withStatus.parse(subIssue));

  const verdict = evaluateParentIssueProgress({
    state: data.state,
    status,
    subIssues,
  });

  if (verdict.action === "leave") {
    return { reason: verdict.reason, status: "left" };
  }

  if (dryRun) {
    return { status: "would-start", subIssues: subIssues.length };
  }

  const { data: updated } = await octokit.rest.issues.update({
    ...issue,
    status: STARTED_PARENT_STATUS,
  });

  // GitHub ignores the status where it cannot save one.
  if (withStatus.parse(updated).status?.category !== "started") {
    return {
      reason: "GitHub did not save its status",
      status: "left",
    };
  }

  return { status: "started", subIssues: subIssues.length };
};

/** The fields of a result to log. */
export const summarizeStartParentIssueResult = (
  result: StartParentIssueResult
): LogFields => ({
  modelInvoked: false,
  reason: "reason" in result ? result.reason : undefined,
  status: result.status,
  subIssues: "subIssues" in result ? result.subIssues : undefined,
});
