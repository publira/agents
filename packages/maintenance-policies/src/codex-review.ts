import { z } from "zod";

/**
 * The bot login of the Codex GitHub App. GitHub allows no user to register a
 * login with the `[bot]` suffix.
 */
export const CODEX_LOGIN = "chatgpt-codex-connector[bot]";

// The ID of that bot, which stays with it when an App is renamed and another
// one takes its name.
const CODEX_USER_ID = 199_175_422;

/** Whether an account is Codex's, by its login and its ID. */
export const isCodex = (
  account: { login: string; id?: number } | null | undefined
): boolean => account?.login === CODEX_LOGIN && account.id === CODEX_USER_ID;

const SUMMARY_MARKER = "<!-- codex-pull-request-review-summary -->";

// One line of its own, right below the marker.
const STATE_LINE = /^<!-- codex-review-state:v1 (?<state>\{.*\}) -->$/u;
const STATE_NAME = /codex-review-state/gu;

/** A comment on the pull request, with who wrote and last edited it. */
export interface CodexReviewComment {
  id: number;
  url: string;
  body: string;
  /** `null` once the account is deleted; `id` is set for a bot. */
  author: { login: string; id?: number } | null;
  /** Who last edited it, or `null` when nobody did. */
  editor: string | null;
}

export type CodexReviewVerdict =
  | {
      /** Codex completed the code review of the head and found nothing. */
      result: "clean";
      /** The comment that says so. */
      summary: { id: number; url: string };
    }
  /** Codex reports findings on the head, resolved or not. */
  | { result: "findings"; reason: string }
  /** Nothing can be concluded about the head. */
  | { result: "unverified"; reason: string };

// The format as observed, not as documented: OpenAI publishes no contract for
// it. Anything else is not read at all rather than read in part.
const codeReviewState = z.strictObject({
  commit_sha: z
    .string()
    .regex(/^[0-9a-f]{40}$/u)
    .nullable(),
  has_any_findings: z.boolean().nullable(),
  has_unresolved_findings: z.boolean().nullable(),
  status: z.string().nullable(),
});

const reviewState = z.strictObject({
  code_review: codeReviewState,
  // Another review, which never stands in for the code review.
  security_review: z.unknown().optional(),
});

type CodeReviewState = z.infer<typeof codeReviewState>;

const linesOf = (body: string) => body.split(/\r?\n/u);

/**
 * Whether a comment is, or claims to be, Codex's summary of its reviews, by
 * its login and first line alone: enough to tell which events to look into,
 * but not to trust what the comment says.
 */
export const isCodexReviewSummary = (
  body: string,
  authorLogin: string
): boolean =>
  authorLogin === CODEX_LOGIN && linesOf(body)[0] === SUMMARY_MARKER;

/** Reads the state of the code review, or why it cannot be read. */
const readSummary = ({
  body,
  editor,
}: CodexReviewComment): { state: CodeReviewState } | { problem: string } => {
  // Whoever can write to the repository can edit Codex's comment, which
  // keeps Codex as its author.
  if (editor !== null && editor !== CODEX_LOGIN) {
    return { problem: `${editor} edited Codex's review summary` };
  }

  const problem = "Codex's review summary is not in the supported format";
  const source = STATE_LINE.exec(linesOf(body)[1] ?? "")?.groups?.state;

  if (source === undefined || body.match(STATE_NAME)?.length !== 1) {
    return { problem };
  }

  let value: unknown;

  try {
    value = JSON.parse(source);
  } catch {
    return { problem };
  }

  const parsed = reviewState.safeParse(value);

  return parsed.success ? { state: parsed.data.code_review } : { problem };
};

const evaluateState = (
  state: CodeReviewState,
  headSha: string,
  summary: { id: number; url: string }
): CodexReviewVerdict => {
  if (state.commit_sha !== headSha) {
    return {
      reason:
        state.commit_sha === null
          ? "Codex's review summary names no reviewed commit"
          : `Codex's latest code review is of ${state.commit_sha.slice(0, 7)}, not of the head`,
      result: "unverified",
    };
  }

  if (
    state.has_any_findings === true ||
    state.has_unresolved_findings === true
  ) {
    return {
      reason: "Codex reports findings on the head",
      result: "findings",
    };
  }

  if (state.status !== "completed") {
    return {
      reason: `Codex's code review of the head is not completed: ${JSON.stringify(state.status)}`,
      result: "unverified",
    };
  }

  return state.has_any_findings === false &&
    state.has_unresolved_findings === false
    ? { result: "clean", summary }
    : {
        reason:
          "Codex's review summary does not tell whether it found anything",
        result: "unverified",
      };
};

/**
 * Decides from a pull request's comments whether Codex's latest code review
 * is of the head and found nothing. Codex keeps one comment per pull request,
 * which it edits as its reviews proceed, and which holds their state as JSON
 * in an HTML comment.
 *
 * Only a comment by the Codex App counts that nobody else edited and that is
 * in exactly the known format. With several of them, one may be a reply whose
 * text someone led Codex to write, so none tells that the head is clean; that
 * any of them reports findings on the head still counts, which only ever
 * takes an approval away.
 */
export const evaluateCodexReview = (
  comments: readonly CodexReviewComment[],
  headSha: string
): CodexReviewVerdict => {
  const verdicts = comments.flatMap((comment): CodexReviewVerdict[] => {
    const { author, body, id, url } = comment;

    if (!isCodex(author) || !isCodexReviewSummary(body, CODEX_LOGIN)) {
      return [];
    }

    const read = readSummary(comment);

    return [
      "problem" in read
        ? { reason: read.problem, result: "unverified" }
        : evaluateState(read.state, headSha, { id, url }),
    ];
  });

  const [first] = verdicts;

  if (first === undefined) {
    return { reason: "Codex posted no review summary", result: "unverified" };
  }

  if (verdicts.length === 1) {
    return first;
  }

  return (
    verdicts.find(({ result }) => result === "findings") ?? {
      reason: `Codex posted ${verdicts.length} review summaries, so which one counts is unclear`,
      result: "unverified",
    }
  );
};
