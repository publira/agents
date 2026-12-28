import { RENOVATE_LOGIN } from "./renovate-update.ts";

/** One `Assisted-by:` value; the model is left out when it is unknown. */
export interface AgentDisclosure {
  agent: string;
  model?: string;
}

// A trailer as Git reads one: a token of letters, digits, and hyphens, then a
// colon.
const TRAILER = /^(?<token>[a-z0-9-]+)[ \t]*:/iu;

// The line `git cherry-pick -x` adds among the trailers.
const CHERRY_PICK = /^\(cherry picked from commit [0-9a-f]+\)$/u;
const CONTINUATION = /^[ \t]+\S/u;
const CODE_FENCE = /^ {0,3}(?<fence>`{3,}|~{3,})/u;

const linesOf = (text: string): string[] =>
  text.replaceAll(/\r\n?/gu, "\n").trimEnd().split("\n");

const parseDisclosure = (value: string): AgentDisclosure | undefined => {
  const text = value.replaceAll(/\s+/gu, " ").trim();
  const colon = text.indexOf(":");
  const agent = (colon === -1 ? text : text.slice(0, colon)).trim();
  const model = colon === -1 ? "" : text.slice(colon + 1).trim();

  if (agent === "") {
    return undefined;
  }

  return model === "" ? { agent } : { agent, model };
};

/** Writes a disclosure as the trailer that carries it. */
export const formatAgentDisclosure = ({
  agent,
  model,
}: AgentDisclosure): string =>
  `Assisted-by: ${[agent, ...(model === undefined ? [] : [model])].join(":")}`;

// Drops repeats, keeping the order in which the values are first seen.
const distinct = (
  disclosures: readonly AgentDisclosure[]
): AgentDisclosure[] => [
  ...new Map(
    disclosures.map((disclosure) => [
      formatAgentDisclosure(disclosure),
      disclosure,
    ])
  ).values(),
];

const without = (
  disclosures: readonly AgentDisclosure[],
  excluded: readonly AgentDisclosure[]
): AgentDisclosure[] => {
  const keys = new Set(excluded.map(formatAgentDisclosure));

  return disclosures.filter(
    (disclosure) => !keys.has(formatAgentDisclosure(disclosure))
  );
};

/** Whether two lists disclose the same agents and models, in any order. */
export const areSameDisclosures = (
  a: readonly AgentDisclosure[],
  b: readonly AgentDisclosure[]
): boolean => without(a, b).length === 0 && without(b, a).length === 0;

/** Reads the `Assisted-by` values among lines, whatever the others are. */
export const disclosuresIn = (lines: readonly string[]): AgentDisclosure[] => {
  const values: string[] = [];
  let open = false;

  for (const line of lines) {
    const trailer = TRAILER.exec(line)?.groups;

    if (trailer !== undefined) {
      open = trailer.token?.toLowerCase() === "assisted-by";

      if (open) {
        values.push(line.slice(line.indexOf(":") + 1));
      }
    } else if (open && CONTINUATION.test(line)) {
      values.push(`${values.pop() ?? ""} ${line}`);
    } else {
      open = false;
    }
  }

  return distinct(values.flatMap((value) => parseDisclosure(value) ?? []));
};

/** Whether every line of a paragraph belongs to a trailer. */
export const isTrailerBlock = (paragraph: readonly string[]): boolean =>
  paragraph.every(
    (line, index) =>
      TRAILER.test(line) ||
      CHERRY_PICK.test(line) ||
      (index > 0 && CONTINUATION.test(line))
  );

/**
 * Reads the distinct `Assisted-by` values of a commit message's trailer
 * block: its last paragraph, after the subject, when every line of it is a
 * trailer. Lines elsewhere, such as an example in the prose, are no trailers.
 */
export const readAgentDisclosures = (message: string): AgentDisclosure[] => {
  const lines = linesOf(message);
  const blank = lines.findLastIndex((line) => line.trim() === "");

  if (blank === -1) {
    return [];
  }

  const block = lines.slice(blank + 1);

  return isTrailerBlock(block) ? disclosuresIn(block) : [];
};

/**
 * The lines of a Markdown text, with those of its fenced code blocks, which
 * may show examples, blanked out as fences: no trailer, and no blank line that
 * would start a paragraph.
 */
export const withoutCode = (text: string): string[] => {
  let fence: string | undefined;

  return linesOf(text).map((line) => {
    const run = CODE_FENCE.exec(line)?.groups?.fence ?? "";

    if (fence === undefined) {
      if (run === "") {
        return line;
      }

      fence = run;
    } else if (run.startsWith(fence) && line.trim() === run) {
      fence = undefined;
    }

    return "```";
  });
};

export interface AgentDisclosureInput {
  /** Whether the pull request is open. */
  open: boolean;
  /** Whether it is a draft, which is reviewed once ready. */
  draft: boolean;
  /** The login of its author, unset once the account is deleted. */
  author: string | undefined;
  /** The pull request's body, which the squash commit takes as its message. */
  body: string;
  /** The commit the pull request's head was at when it was read. */
  headSha: string;
  /**
   * How many commits it has. GitHub lists at most 250 of a pull request's
   * commits, so `commits` can fall short of this.
   */
  commitCount: number;
  /** Its commits, oldest first, as far as GitHub lists them. */
  commits: readonly { sha: string; message: string }[];
}

export type AgentDisclosureVerdict =
  /** The state is unknown or not to be reviewed: change no review. */
  | { action: "leave"; reason: string }
  /** Nothing to correct: an earlier change request no longer applies. */
  | { action: "clear"; reason: string }
  | {
      action: "request";
      /** What the body has to end with, in the order the commits name it. */
      expected: AgentDisclosure[];
      /** Those of `expected` that the body does not name anywhere. */
      missing: AgentDisclosure[];
      /** Those of `expected` that it names outside its last block only. */
      misplaced: AgentDisclosure[];
      /** Those its last block names although no commit does. */
      unexpected: AgentDisclosure[];
    };

/**
 * Decides whether the `Assisted-by` trailers that end a pull request's body
 * disclose the same agents and models as the trailers of its commits. The
 * squash commit takes the body as its message, so what the body lacks is lost.
 * Without a commit that discloses an agent there is nothing to preserve, and
 * the body is not looked at. Nor is it on a pull request that Renovate opened,
 * whoever made its commits: Renovate rewrites the body, so nobody can correct
 * it there. That clears the check rather than leaving it, so that an earlier
 * change request is dismissed.
 */
export const evaluateAgentDisclosures = ({
  open,
  draft,
  author,
  body,
  headSha,
  commitCount,
  commits,
}: AgentDisclosureInput): AgentDisclosureVerdict => {
  if (!open) {
    return { action: "leave", reason: "it is not open" };
  }

  if (draft) {
    return { action: "leave", reason: "it is a draft" };
  }

  if (commits.length < commitCount) {
    return {
      action: "leave",
      reason: `GitHub lists only ${commits.length} of its ${commitCount} commits`,
    };
  }

  // A push between the two reads; its own event evaluates the new head.
  if (!commits.some(({ sha }) => sha === headSha)) {
    return {
      action: "leave",
      reason: `the commits GitHub lists do not include the head ${headSha}`,
    };
  }

  if (author === RENOVATE_LOGIN) {
    return { action: "clear", reason: "Renovate rewrites its description" };
  }

  const expected = distinct(
    commits.flatMap(({ message }) => readAgentDisclosures(message))
  );

  if (expected.length === 0) {
    return { action: "clear", reason: "no commit discloses an agent" };
  }

  // The body follows the title in the squash commit's message, after a blank
  // line, so a body that is nothing but trailers is a trailer block too.
  const prose = withoutCode(body);
  const disclosed = readAgentDisclosures(`title\n\n${prose.join("\n")}`);
  const absent = without(expected, disclosed);
  const unexpected = without(disclosed, expected);

  if (absent.length === 0 && unexpected.length === 0) {
    return {
      action: "clear",
      reason: "the body ends with the disclosures of its commits",
    };
  }

  const missing = without(absent, disclosuresIn(prose));

  return {
    action: "request",
    misplaced: without(absent, missing),
    expected,
    missing,
    unexpected,
  };
};
