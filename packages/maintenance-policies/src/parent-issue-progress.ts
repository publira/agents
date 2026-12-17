/**
 * An issue's status as the REST API reports it, by its category: `backlog`
 * (Draft, Backlog), `planned` (Todo), `started` (In progress, In review),
 * `completed` (Done), `not_planned`, or `duplicate`. `null` when the issue has
 * none, such as one in a repository without issue statuses.
 */
export type IssueStatus = { category: string } | null;

export interface ParentIssueProgressInput {
  /** The parent's state as the REST API reports it: `open` or `closed`. */
  state: string;
  status: IssueStatus;
  /**
   * The states and statuses of all of its sub-issues, in any repository. Not
   * read once the parent has left the backlog.
   */
  subIssues: readonly { state: string; status: IssueStatus }[];
}

export type ParentIssueProgressVerdict =
  | { action: "start" }
  | { action: "leave"; reason: string };

/** The categories of a sub-issue whose work has started. */
const STARTED = new Set(["started", "completed"]);

/**
 * Whether work on an issue has started: it is In progress, In review, or
 * Done. One closed as not planned or as a duplicate did no work.
 */
export const isIssueStarted = (status: IssueStatus): boolean =>
  status !== null && STARTED.has(status.category);

/** The categories of a parent that nobody has started yet. */
const NOT_STARTED = new Set(["backlog", "planned"]);

/**
 * Whether an issue can still be started: it is open, and in the backlog, to
 * do, or without a status. Only then do its sub-issues decide.
 */
export const isParentIssueStartable = ({
  state,
  status,
}: Pick<ParentIssueProgressInput, "state" | "status">): boolean =>
  state === "open" && (status === null || NOT_STARTED.has(status.category));

const leave = (reason: string): ParentIssueProgressVerdict => ({
  action: "leave",
  reason,
});

/**
 * Decides whether an issue is started because one of its sub-issues is: it is
 * moved to In progress while it is open and not started, and any of its
 * sub-issues is started or done, as long as one of them is still open. A sub-issue closed as not planned or as a
 * duplicate did no work toward the parent, and does not count.
 *
 * A parent only moves forward: one already In progress or In review, or
 * closed, is left as it is.
 */
export const evaluateParentIssueProgress = ({
  state,
  status,
  subIssues,
}: ParentIssueProgressInput): ParentIssueProgressVerdict => {
  if (!isParentIssueStartable({ state, status })) {
    return leave(
      state === "open"
        ? `its status is already ${status?.category}`
        : "it is closed"
    );
  }

  if (subIssues.length === 0) {
    return leave("it has no sub-issues");
  }

  // Closing it is `evaluateParentIssue`'s decision, and a status write
  // racing that close would reopen it.
  if (subIssues.every((subIssue) => subIssue.state !== "open")) {
    return leave("all of its sub-issues are closed");
  }

  if (!subIssues.some((subIssue) => isIssueStarted(subIssue.status))) {
    return leave(`none of its ${subIssues.length} sub-issues is started`);
  }

  return { action: "start" };
};
