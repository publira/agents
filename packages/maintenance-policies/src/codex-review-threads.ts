import { isCodex } from "./codex-review.ts";

/** A review thread of a pull request, with who wrote each comment in it. */
export interface CodexReviewThread {
  isResolved: boolean;
  /** Oldest first; the first one started the thread. */
  comments: readonly {
    /** `null` once the account is deleted; `id` is set for a bot. */
    author: { login: string; type: string; id?: number } | null;
  }[];
}

export interface CodexThreadContext {
  /** The login of the pull request's author, unset once it is deleted. */
  author: string | undefined;
  /** The logins of the repliers who can write to the repository. */
  maintainers: ReadonlySet<string>;
}

type Account = NonNullable<CodexReviewThread["comments"][number]["author"]>;

/** Who replied, if the thread is Codex's, open, and Codex had not the last word. */
const repliersOf = ({ comments, isResolved }: CodexReviewThread): Account[] => {
  const [first, ...replies] = comments;

  if (
    isResolved ||
    !isCodex(first?.author) ||
    isCodex(comments.at(-1)?.author)
  ) {
    return [];
  }

  return replies.flatMap(({ author }) =>
    // Codex does not answer itself, also not on a pull request it opened.
    author === null || isCodex(author) ? [] : [author]
  );
};

/**
 * The people whose permission on the repository decides whether one of the
 * threads is answered, for the caller to look up. The pull request's author
 * needs none, and a bot's reply counts only when it is the author.
 */
export const listCodexThreadRepliers = (
  threads: readonly CodexReviewThread[],
  author: string | undefined
): string[] => [
  ...new Set(
    threads.flatMap((thread) => {
      const repliers = repliersOf(thread);

      return repliers.some(({ login }) => login === author)
        ? []
        : repliers.flatMap(({ login, type }) =>
            type === "User" ? [login] : []
          );
    })
  ),
];

/**
 * The review threads to resolve once Codex's review of the head is clean:
 * those that are open, that Codex started, that the pull request's author or
 * someone who can write to the repository replied to, and whose last comment
 * is not Codex's. Whether a reply settles the finding is not judged; the clean
 * review of the head is what tells that.
 */
export const findAnsweredCodexThreads = <Thread extends CodexReviewThread>(
  threads: readonly Thread[],
  { author, maintainers }: CodexThreadContext
): Thread[] =>
  threads.filter((thread) =>
    repliersOf(thread).some(
      ({ login }) => login === author || maintainers.has(login)
    )
  );
