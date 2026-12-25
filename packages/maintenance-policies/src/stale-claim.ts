/** The status that, with an assignee, claims an issue, as the REST API names it. */
export const CLAIMED_ISSUE_STATUS = "In progress";

/** The status an issue is released to, the one a new issue gets. */
export const RELEASED_ISSUE_STATUS = "Backlog";

/** How many days without activity make a claim stale. */
export const STALE_CLAIM_DAYS = 7;

/** How many days the assignees have to answer before the issue is released. */
export const STALE_CLAIM_ANSWER_DAYS = 7;

const DAY_MS = 24 * 60 * 60 * 1000;

// GitHub sets an issue's last update when a comment is posted, but not
// necessarily to the same second. Kept short, because an update by someone
// else in this time shows only when something else than the issue tells of it.
const OWN_UPDATE_MS = 10_000;

const ASKED_MARKER_START = "<!-- chachamaru:stale-claim-asked ";

const RELEASED_MARKER_START = "<!-- chachamaru:stale-claim-released ";

const ASKED_MARKER =
  /^<!-- chachamaru:stale-claim-asked activity=(?<activity>\S+) release=(?<release>\d{4}-\d{2}-\d{2}) -->/u;

// GitHub records these on behalf of whoever is mentioned or subscribed, such
// as by the bot's own comment, so they say nothing about that person.
const PASSIVE_EVENTS = new Set(["mentioned", "subscribed", "unsubscribed"]);

/** What the listing of a repository's issues tells of one. */
export interface ClaimedIssue {
  /** The state as the REST API reports it: `open` or `closed`. */
  state: string;
  /** The name of its status, unset where a repository has none. */
  status?: string;
  /** The logins of its assignees. */
  assignees: readonly string[];
  /** How many sub-issues it has. */
  subIssues: number;
  updatedAt: Date;
}

/** An entry of an issue's timeline. */
export interface ClaimTimelineEntry {
  /** What happened, as the REST API names it, such as `assigned`. */
  event: string;
  at: Date;
  /** When it was last edited, for a comment. */
  updatedAt?: Date;
  /** The comment, when the entry is one. */
  comment?: { id: number; author?: string; body: string };
  /** When the pull request that refers to the issue was last updated. */
  pullRequestUpdatedAt?: Date;
}

export interface StaleClaimInput {
  /** Read last, so that its last update covers what the rest missed. */
  issue: ClaimedIssue;
  /** Its whole timeline, oldest first. */
  timeline: readonly ClaimTimelineEntry[];
  /** Whether an open pull request, a draft included, will close it. */
  hasClosingPullRequest: boolean;
  /** When its description was last edited, unset when nobody did. */
  bodyEditedAt?: Date;
  /** The login whose comments ask and release. */
  author: string;
  now: Date;
}

/** The bot's comment that asks the assignees about their claim. */
export interface StaleClaimRequest {
  commentId: number;
  /** The last activity before the bot asked, which identifies the claim. */
  activityAt: Date;
  /** The day the issue is released on, in UTC, such as `2026-12-25`. */
  releaseOn: string;
}

export type StaleClaimVerdict = {
  /** When something last happened, apart from the bot's own comments on the claim. */
  activityAt: Date;
  /** The whole days since then. */
  idleDays: number;
} & (
  | { action: "leave"; reason: string }
  | { action: "ask"; releaseOn: string }
  | { action: "release"; request: StaleClaimRequest }
);

/**
 * Starts the comment that asks about a claim. The time of the last activity
 * before it identifies the claim, so the same claim gets no second comment.
 */
export const staleClaimAskedMarker = (activityAt: Date): string =>
  `${ASKED_MARKER_START}activity=${activityAt.toISOString()} `;

/** Starts the comment that tells of the release a comment had announced. */
export const staleClaimReleasedMarker = (requestCommentId: number): string =>
  `${RELEASED_MARKER_START}request=${requestCommentId} -->`;

/** The comment that asks the assignees to continue or release an issue. */
export const staleClaimAskedComment = ({
  assignees,
  activityAt,
  idleDays,
  releaseOn,
}: {
  assignees: readonly string[];
  activityAt: Date;
  idleDays: number;
  releaseOn: string;
}): string =>
  `${staleClaimAskedMarker(activityAt)}release=${releaseOn} -->
${assignees.map((login) => `@${login}`).join(" ")} This issue is assigned and ${CLAIMED_ISSUE_STATUS}, but nothing has happened on it for ${idleDays} days, and no open pull request closes it.

- If you are still working on it, say so in a comment.
- If you are not, remove your assignment and set the status back to ${RELEASED_ISSUE_STATUS}, so that someone else can take it up.

Without any activity until then, I will release the issue myself on ${releaseOn} (UTC).`;

/** The comment that says that the bot releases an issue. */
export const staleClaimReleasedComment = ({
  assignees,
  request,
}: {
  assignees: readonly string[];
  request: StaleClaimRequest;
}): string => {
  const names = assignees.map((login) => `\`${login}\``).join(", ");

  return `${staleClaimReleasedMarker(request.commentId)}
There was no activity on this issue by ${request.releaseOn}, so I am releasing it: I remove the assignment of ${names} and set the status back to ${RELEASED_ISSUE_STATUS}. To take it up again, assign yourself and set the status to ${CLAIMED_ISSUE_STATUS}.`;
};

const readRequest = (
  comment: NonNullable<ClaimTimelineEntry["comment"]>
): StaleClaimRequest | undefined => {
  const { activity, release } = ASKED_MARKER.exec(comment.body)?.groups ?? {};

  if (
    activity === undefined ||
    release === undefined ||
    Number.isNaN(Date.parse(activity)) ||
    Number.isNaN(Date.parse(release))
  ) {
    return undefined;
  }

  return {
    activityAt: new Date(activity),
    commentId: comment.id,
    releaseOn: release,
  };
};

/** Why an issue claims no work, or `undefined` when it does. */
const findUnclaimedReason = ({
  state,
  status,
  assignees,
  subIssues,
}: ClaimedIssue): string | undefined => {
  if (state !== "open") {
    return "it is closed";
  }

  if (assignees.length === 0) {
    return "nobody is assigned";
  }

  if (status !== CLAIMED_ISSUE_STATUS) {
    return status === undefined
      ? "it has no status"
      : `its status is ${status}`;
  }

  return subIssues > 0 ? "its status follows its sub-issues" : undefined;
};

/** Whether an issue claims that somebody works on it. */
export const isIssueClaimed = (issue: ClaimedIssue): boolean =>
  findUnclaimedReason(issue) === undefined;

/**
 * Whether a claimed issue was last updated so long ago that it is likely to
 * be asked about or released, a day of tolerance included for the time of
 * day of each run. It says which issues to evaluate first, not which to leave
 * out: the bot's comment on a release that then failed updates an issue too.
 */
export const isLongUnchanged = (
  issue: Pick<ClaimedIssue, "updatedAt">,
  now: Date
): boolean =>
  now.getTime() - issue.updatedAt.getTime() >=
  (Math.min(STALE_CLAIM_DAYS, STALE_CLAIM_ANSWER_DAYS) - 1) * DAY_MS;

/** Whether an entry is a comment of the bot on the claim itself. */
const isClaimComment = (
  { comment }: ClaimTimelineEntry,
  author: string
): boolean =>
  comment?.author === author &&
  (comment.body.startsWith(ASKED_MARKER_START) ||
    comment.body.startsWith(RELEASED_MARKER_START));

/**
 * When something last happened on an issue, in milliseconds since the epoch:
 * an entry of its timeline, an edit of a comment or the description, an update
 * of a pull request that refers to it, or any other update of the issue. The
 * timeline has no entry for a change of status, which only the issue's last
 * update tells of. That update does not count when one of the bot's own
 * comments on the claim explains it.
 */
const findLastActivity = (
  { issue, timeline, bodyEditedAt, author }: StaleClaimInput,
  request: StaleClaimRequest | undefined
): number => {
  const times = timeline
    .filter(
      (entry) =>
        !isClaimComment(entry, author) && !PASSIVE_EVENTS.has(entry.event)
    )
    .flatMap(({ at, pullRequestUpdatedAt, updatedAt }) => [
      at.getTime(),
      updatedAt?.getTime() ?? 0,
      pullRequestUpdatedAt?.getTime() ?? 0,
    ]);

  const lastKnown = Math.max(bodyEditedAt?.getTime() ?? 0, ...times);
  const updatedAt = issue.updatedAt.getTime();

  const lastOwn = Math.max(
    0,
    ...timeline
      .filter((entry) => isClaimComment(entry, author))
      .map(({ at }) => at.getTime())
  );

  return request !== undefined && updatedAt <= lastOwn + OWN_UPDATE_MS
    ? lastKnown
    : Math.max(updatedAt, lastKnown);
};

/**
 * Decides whether an issue claims work that nobody is doing: it is open,
 * assigned, and In progress, no open pull request will close it, and nothing
 * has happened on it for {@link STALE_CLAIM_DAYS}. The bot first asks the
 * assignees, and releases the issue {@link STALE_CLAIM_ANSWER_DAYS} later, on
 * the day it named.
 *
 * Any activity after the last one the request names answers it. Once the
 * issue is quiet for as long again, the bot asks again and names a new day,
 * so it never releases an issue on a day that nobody was told.
 */
export const evaluateStaleClaim = (
  input: StaleClaimInput
): StaleClaimVerdict => {
  const { issue, timeline, hasClosingPullRequest, author, now } = input;

  const request = timeline
    .flatMap((entry) =>
      entry.comment !== undefined && isClaimComment(entry, author)
        ? [readRequest(entry.comment)]
        : []
    )
    .findLast((read) => read !== undefined);

  const lastActivity = findLastActivity(input, request);

  // Compared with what the request names rather than with when it was made,
  // so that something that happened while the bot asked is an answer too.
  const pending =
    request !== undefined && lastActivity <= request.activityAt.getTime()
      ? request
      : undefined;

  // A change of status before the request is known from the request alone.
  const activityAt = pending?.activityAt ?? new Date(lastActivity);

  const idleDays = Math.floor((now.getTime() - activityAt.getTime()) / DAY_MS);

  const activity = { activityAt, idleDays };

  const leave = (reason: string): StaleClaimVerdict => ({
    ...activity,
    action: "leave",
    reason,
  });

  const unclaimed = findUnclaimedReason(issue);

  if (unclaimed !== undefined) {
    return leave(unclaimed);
  }

  if (hasClosingPullRequest) {
    return leave("an open pull request closes it");
  }

  if (pending !== undefined) {
    return now.getTime() >= Date.parse(pending.releaseOn)
      ? { ...activity, action: "release", request: pending }
      : leave(`its assignees have until ${pending.releaseOn} to answer`);
  }

  if (idleDays < STALE_CLAIM_DAYS) {
    return leave(`it was active within the last ${STALE_CLAIM_DAYS} days`);
  }

  return {
    ...activity,
    action: "ask",
    releaseOn: new Date(now.getTime() + STALE_CLAIM_ANSWER_DAYS * DAY_MS)
      .toISOString()
      .slice(0, 10),
  };
};
