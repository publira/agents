import { codeSpan } from "#sandbox/code-block.ts";

import type { ApproveEquivalentRenovateUpdateResult } from "./approve-equivalent-renovate-update.ts";
import type { AutoMergeRenovateUpdateResult } from "./auto-merge-renovate-update.ts";
import type { ChangeRequestGroundName } from "./change-request-grounds.ts";
import type { LabelReviewSizeResult } from "./label-review-size.ts";
import type { RequestChangesResult } from "./request-changes.ts";

/** Marks the one comment on a pull request that holds the bot's answer. */
export const STATUS_MARKER = "<!-- chachamaru:status -->";

// GitHub refuses a comment over 65,536 characters, and a reason can name
// every check that failed.
const MAX_REASON_LENGTH = 2000;

/** On what an approval of the bot rests. */
export type ApprovalGround = "codex-review" | "command" | "precedent";

/** What the bot makes of a pull request at one head. */
export interface PullRequestStatus {
  headSha: string;
  evaluatedAt: Date;
  /** Unset for a pull request that is not Renovate's. */
  renovate?: {
    /** Evaluated in a dry run, with what may be told in public. */
    approval: ApproveEquivalentRenovateUpdateResult;
    /**
     * What became of the bot's approval of the head on a precedent, of which
     * it submits one at most; unset when it submitted none.
     */
    submitted?: "dismissed" | "stands";
    autoMerge: AutoMergeRenovateUpdateResult;
  };
  changeRequest: {
    status: RequestChangesResult["status"];
    /** Whether the bot opened the pull request itself. */
    ownPullRequest: boolean;
    /** Whether a request for changes by the bot stands now. */
    stands: boolean;
    /** Why each ground calls for a request, or does not. */
    grounds: Record<ChangeRequestGroundName, string>;
  };
  reviewSize: LabelReviewSizeResult;
  /** The grounds of the bot's approvals of the head; empty when none stands. */
  approvalGrounds: ApprovalGround[];
}

const GROUND_NAMES: Record<ApprovalGround, string> = {
  "codex-review": "Codex's code review",
  command: "a maintainer's command",
  precedent: "a precedent",
};

// Names that others chose, such as a check's or a branch's, are shown as code
// only, where they are neither markup nor mentions.
const quote = (reason: string): string =>
  codeSpan(
    reason.length > MAX_REASON_LENGTH
      ? `${reason.slice(0, MAX_REASON_LENGTH).toWellFormed()}…`
      : reason
  );

const entry = (
  title: string,
  job: string,
  status: string,
  sentences: readonly string[]
): string =>
  [`- **${title}** (\`${job}\`): \`${status}\`.`, ...sentences].join(" ");

const describeConditions = (
  approval: ApproveEquivalentRenovateUpdateResult
): string[] => {
  if (!("conditions" in approval)) {
    return [];
  }

  const failed = approval.conditions.find(({ passed }) => !passed);

  if (failed !== undefined) {
    return [
      `The condition \`${failed.condition}\` does not hold: ${quote(failed.detail)}.`,
    ];
  }

  const precedent = approval.conditions.find(
    ({ condition }) => condition === "precedent"
  );

  return [
    "Every condition holds.",
    ...(precedent === undefined
      ? []
      : [`The precedent: ${quote(precedent.detail)}.`]),
  ];
};

const SUBMITTED = {
  dismissed:
    "The bot's approval of this head on a precedent was dismissed, and the bot submits no other for the same head.",
  stands: "The bot approved this head on a precedent.",
};

const approvalEntry = ({
  approval,
  submitted,
}: NonNullable<PullRequestStatus["renovate"]>): string =>
  entry(
    "Renovate approval",
    "approve-equivalent-renovate-update",
    submitted === undefined ? approval.status : "already-reviewed",
    [
      ...(submitted === undefined
        ? []
        : [SUBMITTED[submitted], "Evaluated again:"]),
      ...describeConditions(approval),
    ]
  );

const autoMergeEntry = ({
  autoMerge,
}: NonNullable<PullRequestStatus["renovate"]>): string =>
  entry("Renovate auto-merge", "auto-merge-renovate-update", autoMerge.status, [
    ...("reason" in autoMerge ? [`${quote(autoMerge.reason)}.`] : []),
    ...(autoMerge.status === "disabled"
      ? ["Auto-merge is turned off for the bot."]
      : []),
    ...("mergeMethod" in autoMerge
      ? [`The merge method: \`${autoMerge.mergeMethod}\`.`]
      : []),
    ...(autoMerge.withdrew === undefined
      ? []
      : [
          `The bot's next evaluation takes back what it enabled: ${quote(autoMerge.withdrew)}.`,
        ]),
  ]);

const changeRequestEntry = ({
  status,
  ownPullRequest,
  stands,
  grounds,
}: PullRequestStatus["changeRequest"]): string =>
  [
    entry("Request for changes", "request-changes", status, [
      stands
        ? "The bot's request for changes stands."
        : "No request for changes by the bot stands.",
      ...(ownPullRequest
        ? ["The bot opened this pull request, so it cannot request changes."]
        : []),
    ]),
    `  - Agent disclosures: ${quote(grounds["agent-disclosures"])}.`,
    `  - The squash commit's message: ${quote(grounds["squash-commit"])}.`,
    `  - The bot's configuration files: ${quote(grounds["config-files"])}.`,
  ].join("\n");

const reviewSizeEntry = (result: LabelReviewSizeResult): string =>
  entry("Review size", "label-review-size", result.status, [
    ...(result.score === undefined || result.label === undefined
      ? []
      : [`The changes score ${result.score}, which is \`${result.label}\`.`]),
    ...("reason" in result ? [`${quote(result.reason)}.`] : []),
  ]);

const approvalSentence = (grounds: readonly ApprovalGround[]): string =>
  grounds.length === 0
    ? "- **The bot's approval**: none of this head stands."
    : `- **The bot's approval** of this head stands, on ${grounds.map((ground) => GROUND_NAMES[ground]).join(" and ")}.`;

/**
 * Writes the comment that tells what the bot makes of a pull request. It
 * holds the statuses and reasons that the jobs log, and nothing that anyone
 * wrote on the pull request.
 */
export const formatStatusAnswer = (status: PullRequestStatus): string => {
  const { renovate } = status;

  return [
    STATUS_MARKER,
    `What Chachamaru makes of ${status.headSha}, evaluated at ${status.evaluatedAt.toISOString()} as in a dry run, by fixed rules and without a model:`,
    [
      ...(renovate === undefined
        ? []
        : [approvalEntry(renovate), autoMergeEntry(renovate)]),
      changeRequestEntry(status.changeRequest),
      reviewSizeEntry(status.reviewSize),
      approvalSentence(status.approvalGrounds),
    ].join("\n"),
    ...(renovate === undefined
      ? []
      : [
          "Not evaluated here: the sync of the Dev Container lock files and the regeneration of generated output, which the bot evaluates on a push and at its hourly sweep, and lint fixes and release age exemptions, which it evaluates when the checks of the head fail and at the sweep.",
        ]),
    "Giving the command again updates this comment.",
  ].join("\n\n");
};
