/**
 * The label that marks an Issue whose prerequisite is merged into the default
 * branch, and which waits for the next release to carry it.
 */
export const WAITING_FOR_RELEASE_LABEL = "waiting-for-release";

export interface WaitingForReleaseInput {
  /**
   * When {@link WAITING_FOR_RELEASE_LABEL} was last applied to the Issue, or
   * `undefined` when no event tells.
   */
  labeledAt: Date | undefined;
  /** When the commit the published release is tagged on was made. */
  taggedAt: Date;
}

export type WaitingForReleaseVerdict =
  | { action: "clear" }
  | { action: "leave"; reason: string };

/**
 * Decides whether a published release ends an Issue's wait for
 * {@link WAITING_FOR_RELEASE_LABEL}. The label is applied only once the
 * prerequisite is merged into the default branch, which every release is cut
 * from, so a label applied by the time the tagged commit was made marks a
 * prerequisite the release carries. One applied later may mark a
 * prerequisite merged between the tag and the publication, which the release
 * does not carry, so it stays for the next release.
 */
export const evaluateWaitingForRelease = ({
  labeledAt,
  taggedAt,
}: WaitingForReleaseInput): WaitingForReleaseVerdict => {
  if (labeledAt === undefined) {
    return {
      action: "leave",
      reason: "no event tells when the label was applied",
    };
  }

  if (labeledAt.getTime() > taggedAt.getTime()) {
    return {
      action: "leave",
      reason:
        "the label was applied after the tagged commit was made, so the release may not carry the prerequisite",
    };
  }

  return { action: "clear" };
};
