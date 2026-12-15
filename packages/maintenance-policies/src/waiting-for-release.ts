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
  /**
   * Whether the published release's tagged commit contains the default
   * branch as it was when the label was applied: `undefined` when the branch
   * had no commit by then, or when no event tells when that was.
   */
  releaseContainsLabeledBranch: boolean | undefined;
}

export type WaitingForReleaseVerdict =
  | { action: "clear" }
  | { action: "leave"; reason: string };

/**
 * Decides whether a published release ends an Issue's wait for
 * {@link WAITING_FOR_RELEASE_LABEL}. The label is applied only once the
 * prerequisite is merged into the default branch, so the branch as it was
 * when the label was applied holds the prerequisite, and a release whose
 * tagged commit contains that state carries it, even when the tagged commit
 * is the prerequisite's own merge. A release that does not contain it, such
 * as one tagged before a later merge, may not carry the prerequisite, so the
 * label stays for the next release.
 */
export const evaluateWaitingForRelease = ({
  labeledAt,
  releaseContainsLabeledBranch,
}: WaitingForReleaseInput): WaitingForReleaseVerdict => {
  if (labeledAt === undefined) {
    return {
      action: "leave",
      reason: "no event tells when the label was applied",
    };
  }

  if (releaseContainsLabeledBranch === undefined) {
    return {
      action: "leave",
      reason: "the default branch had no commit when the label was applied",
    };
  }

  if (!releaseContainsLabeledBranch) {
    return {
      action: "leave",
      reason:
        "the release does not contain the default branch as it was when the label was applied, so it may not carry the prerequisite",
    };
  }

  return { action: "clear" };
};
