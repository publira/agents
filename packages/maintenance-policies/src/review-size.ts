import { parse } from "yaml";
import { z } from "zod";

/**
 * Where a repository declares what its files weigh. A repository without it
 * is not scored.
 */
export const REVIEW_SIZE_CONFIG_PATH = ".chachamaru/review-size.yml";

/**
 * Where {@link REVIEW_SIZE_CONFIG_JSON_SCHEMA} is served, from the bot's own
 * deployment, and the schema's `$id`. `v1` is its major version, raised only
 * for a change that makes a valid declaration invalid.
 */
export const REVIEW_SIZE_CONFIG_SCHEMA_URL =
  "https://chachamaru.publira.dev/schemas/review-size/v1.json";

// The descriptions become the JSON Schema's, which an editor shows on hover.
// The refinement has no JSON Schema form, so the description states it.
const pathPattern = z
  .string()
  .min(1)
  .describe(
    "A path from the repository's root, so `pnpm-lock.yaml` matches only the one at the root. `*` matches any characters within a name and `?` a single one; `**` as a whole segment matches any number of directories, so `**/*.md` matches at the root and at every depth, and `e2e/**` everything under `e2e`. Every other character, a bracket included, stands for itself. No segment may be empty, `.`, or `..`, or hold `**` beside anything else."
  )
  .refine(
    (pattern) =>
      pattern
        .split("/")
        .every(
          (segment) =>
            segment === "**" ||
            (segment !== "" &&
              segment !== "." &&
              segment !== ".." &&
              !segment.includes("**"))
        ),
    {
      message:
        "must be a path from the root, without a slash at either end, and with ** only as a whole segment",
    }
  );

const reviewSizeConfig = z
  .strictObject({
    weights: z
      .array(
        z.strictObject({
          coefficient: z
            .number()
            .min(0)
            .describe(
              "What each significant line of a matching file adds to the score. A line of a file that no entry matches adds 1."
            ),
          paths: z
            .array(pathPattern)
            .min(1)
            .describe("The files that the coefficient applies to."),
        })
      )
      .describe(
        "What the repository's files weigh. The first entry that matches a file gives its coefficient, so a specific kind of file goes above the kind that would otherwise take it. A file that no entry matches weighs 1, and one that `.gitattributes` marks as `linguist-generated` or `linguist-vendored` weighs 0 whatever the entries say."
      ),
  })
  .meta({
    description: `What a repository's files weigh in the review size that Chachamaru scores, read from \`${REVIEW_SIZE_CONFIG_PATH}\` on the default branch.`,
    title: "Chachamaru review size",
  });

const { $schema, ...jsonSchema } = z.toJSONSchema(reviewSizeConfig, {
  io: "input",
});

/**
 * {@link REVIEW_SIZE_CONFIG_PATH}'s JSON Schema, for editors and other
 * validators. It cannot express the refinement of the path patterns, so
 * {@link parseReviewSizeConfig} remains the authority.
 */
export const REVIEW_SIZE_CONFIG_JSON_SCHEMA: z.core.JSONSchema.JSONSchema = {
  $id: REVIEW_SIZE_CONFIG_SCHEMA_URL,
  $schema,
  ...jsonSchema,
};

/** What a line of the files that any of the paths matches weighs. */
export interface ReviewSizeWeight {
  coefficient: number;
  /** Paths from the repository's root, with `*`, `**`, and `?`. */
  paths: readonly string[];
}

/** What a repository's files weigh. The first match wins. */
export type ReviewSizeWeights = readonly ReviewSizeWeight[];

export interface ReviewSizeConfig {
  weights: ReviewSizeWeights;
}

export type ReviewSizeConfigParseResult =
  | { result: "valid"; config: ReviewSizeConfig }
  | { result: "invalid"; reason: string };

/** Reads {@link REVIEW_SIZE_CONFIG_PATH}. */
export const parseReviewSizeConfig = (
  source: string
): ReviewSizeConfigParseResult => {
  let value: unknown;

  try {
    value = parse(source);
  } catch (error) {
    return {
      reason: `${REVIEW_SIZE_CONFIG_PATH} is not YAML: ${error instanceof Error ? error.message : String(error)}`,
      result: "invalid",
    };
  }

  const parsed = reviewSizeConfig.safeParse(value);

  return parsed.success
    ? { config: parsed.data, result: "valid" }
    : {
        reason: `${REVIEW_SIZE_CONFIG_PATH}: ${z.prettifyError(parsed.error).replaceAll("\n", " ")}`,
        result: "invalid",
      };
};

/**
 * What a path that no pattern names weighs: an unfamiliar file is read line
 * by line, as source is.
 */
const DEFAULT_COEFFICIENT = 1;

/**
 * A pattern from the repository's root as a regular expression for a path.
 * `path.matchesGlob` never lets `**` cross a directory whose name starts with
 * a dot, such as `.github`. Character classes and escapes are taken
 * literally.
 */
const patternToRegExp = (pattern: string): RegExp => {
  const source = pattern.replaceAll(
    /(?<=^|\/)\*\*\/|(?<=^|\/)\*\*$|\*+|[?.+^${}()|[\]\\]/gu,
    (token) => {
      if (token === "**/") {
        return "(?:[^/]+/)*";
      }

      if (token === "**") {
        return ".+";
      }

      if (token.startsWith("*")) {
        return "[^/]*";
      }

      return token === "?" ? "[^/]" : `\\${token}`;
    }
  );

  return new RegExp(`^${source}$`, "u");
};

/**
 * A `.gitattributes` pattern as one from the repository's root: one without a
 * slash matches a name in any directory.
 */
const anchorAttributesPattern = (pattern: string): string =>
  pattern.includes("/") ? pattern.replace(/^\//u, "") : `**/${pattern}`;

type PathMatcher = (path: string) => boolean;

const UNREVIEWED_ATTRIBUTES = ["linguist-generated", "linguist-vendored"];

/** Whether a line of `.gitattributes` sets an attribute, if it names it. */
const readAttribute = (
  attributes: readonly string[],
  name: string
): boolean | undefined => {
  const last = attributes.findLast(
    (attribute) => attribute.replace(/^[-!]/u, "").split("=", 1)[0] === name
  );

  return last === undefined
    ? undefined
    : last === name || last === `${name}=true`;
};

/**
 * Tells the generated and vendored files, which nobody reviews, from the
 * others, as `.gitattributes` declares them. For each attribute, the last
 * line that matches a path and names the attribute decides.
 */
const createUnreviewedMatcher = (gitattributes: string): PathMatcher => {
  const rules = gitattributes.split("\n").flatMap((line) => {
    const [pattern = "", ...attributes] = line.trim().split(/\s+/u);

    // A comment, or the definition of a macro.
    if (
      pattern === "" ||
      pattern.startsWith("#") ||
      pattern.startsWith("[attr]")
    ) {
      return [];
    }

    const states = UNREVIEWED_ATTRIBUTES.map((name) =>
      readAttribute(attributes, name)
    );

    return states.every((state) => state === undefined)
      ? []
      : [
          {
            expression: patternToRegExp(anchorAttributesPattern(pattern)),
            states,
          },
        ];
  });

  return (path) => {
    const matching = rules.filter(({ expression }) => expression.test(path));

    return UNREVIEWED_ATTRIBUTES.some(
      (_, index) =>
        matching.findLast(({ states }) => states[index] !== undefined)?.states[
          index
        ] === true
    );
  };
};

/** `{`, `}`, `(`, `)`, `[`, `]`, `,`, `;`, and combinations such as `});`. */
const DELIMITERS_ONLY = /^[{}()[\],;]+$/u;

/**
 * One whole JSX tag without attributes, such as `</Card>`, `<Separator />`,
 * or `<>`, or the `>` or `/>` that closes a tag broken across lines. It says
 * as much as the brace beside it.
 */
const JSX_TAG_ONLY = /^(?:<\/?[A-Za-z][\w.]*\s*\/?>|<\/?>|\/?>)$/u;

/** Whether a line of code carries information that a reviewer reads. */
const isSignificantLine = (line: string): boolean => {
  const trimmed = line.trim();

  return (
    trimmed !== "" &&
    !DELIMITERS_ONLY.test(trimmed) &&
    !JSX_TAG_ONLY.test(trimmed)
  );
};

const isSignificantChange = (line: string): boolean =>
  (line.startsWith("+") || line.startsWith("-")) &&
  isSignificantLine(line.slice(1));

/**
 * Counts the significant lines that the hunks of one file add and remove,
 * together. It takes the hunks alone, as GitHub's API returns them for each
 * file of a pull request.
 */
export const countSignificantLines = (hunks: string): number =>
  hunks.split("\n").filter(isSignificantChange).length;

/** A changed file and how many significant lines the change has. */
export interface ReviewSizeFile {
  file: string;
  significantLines: number;
}

const ESCAPED_BYTES = new Map([
  ['"', 0x22],
  ["\\", 0x5c],
  ["a", 0x07],
  ["b", 0x08],
  ["f", 0x0c],
  ["n", 0x0a],
  ["r", 0x0d],
  ["t", 0x09],
  ["v", 0x0b],
]);

/**
 * Reads a path that Git quoted because it holds a quote, a backslash, a
 * control character, or, unless `core.quotePath` is off, a character outside
 * ASCII, whose UTF-8 bytes Git writes in octal.
 */
const unquotePath = (quoted: string): string => {
  const parts = quoted
    .slice(1, quoted.lastIndexOf('"'))
    .matchAll(/\\(?<octal>[0-7]{3})|\\(?<escaped>.)|(?<plain>[^\\]+)/gu);

  return Buffer.concat(
    [...parts].map(({ groups = {} }) => {
      const { octal, escaped, plain = "" } = groups;

      if (octal !== undefined) {
        return Buffer.from([Number.parseInt(octal, 8)]);
      }

      return escaped === undefined
        ? Buffer.from(plain)
        : Buffer.from([ESCAPED_BYTES.get(escaped) ?? 0x3f]);
    })
  ).toString("utf-8");
};

/** The path on a `---` or `+++` line, or `undefined` for `/dev/null`. */
const readHeaderPath = (header: string): string | undefined => {
  const value = header.slice(4);

  // Git ends an unquoted path that holds a space with a tab.
  const path = value.startsWith('"')
    ? unquotePath(value)
    : (value.split("\t", 1)[0] ?? "");

  return path === "/dev/null" ? undefined : path.replace(/^[ab]\//u, "");
};

/** Reads one file's part of a diff, from after its `diff --git`. */
const readFileDiff = (part: string): ReviewSizeFile[] => {
  const lines = part.split("\n");
  const firstHunk = lines.findIndex((line) => line.startsWith("@@"));

  // A rename without a change, a change of mode, or a binary file.
  if (firstHunk === -1) {
    return [];
  }

  // A line in a hunk can read like a header: removing the SQL comment `-- x`
  // gives `--- x`. The headers are above the first hunk only.
  const headers = lines.slice(0, firstHunk);
  const before = headers.find((line) => line.startsWith("--- "));
  const after = headers.find((line) => line.startsWith("+++ "));

  const file =
    (after === undefined ? undefined : readHeaderPath(after)) ??
    (before === undefined ? undefined : readHeaderPath(before));

  return file === undefined
    ? []
    : [
        {
          significantLines: lines.slice(firstHunk).filter(isSignificantChange)
            .length,
          file,
        },
      ];
};

/**
 * Reads the files that a unified diff changes, as `git diff` writes it, or
 * returns `undefined` for text that is no such diff. An empty diff changes no
 * file.
 */
export const readReviewSizeDiff = (
  diff: string
): ReviewSizeFile[] | undefined => {
  if (diff.trim() === "") {
    return [];
  }

  // No line in a hunk starts like this: each starts with a space, `+`, `-`,
  // or a backslash. `^` with the `m` flag would also match after a carriage
  // return or a Unicode line separator within a line.
  const [preamble, ...parts] = diff.split(/(?<=^|\n)diff --git /u);

  return preamble === "" ? parts.flatMap(readFileDiff) : undefined;
};

// Over the last 40 pull requests that publira/publira had merged when these
// were chosen, 16 were `size/xs`, 14 `size/s`, 8 `size/m`, and one each
// `size/l` and `size/xl`: most changes are a short read, and the few that are
// not stand out.
const BUCKETS = [
  { label: "size/xs", max: 60 },
  { label: "size/s", max: 200 },
  { label: "size/m", max: 600 },
  { label: "size/l", max: 1600 },
] as const;

const LARGEST_LABEL = "size/xl";

const SIZE_LABEL_PREFIX = "size/";

/** The label for a pull request's expected review load. */
export type ReviewSizeLabel =
  | (typeof BUCKETS)[number]["label"]
  | typeof LARGEST_LABEL;

export interface ReviewSizeFileScore extends ReviewSizeFile {
  coefficient: number;
  score: number;
}

export interface ReviewSize {
  score: number;
  label: ReviewSizeLabel;
  files: ReviewSizeFileScore[];
}

/** The label that a score falls into. */
export const labelReviewSize = (score: number): ReviewSizeLabel =>
  BUCKETS.find(({ max }) => score <= max)?.label ?? LARGEST_LABEL;

const roundToTenth = (value: number) => Math.round(value * 10) / 10;

export interface ReviewSizeInput {
  weights: ReviewSizeWeights;
  /** The repository's `.gitattributes`, if it has one. */
  gitattributes?: string;
  files: readonly ReviewSizeFile[];
}

/**
 * Scores how much review a change is expected to take: the sum over its
 * files of the significant lines times what a line of such a file weighs. A
 * generated or vendored file weighs nothing.
 */
export const scoreReviewSize = ({
  weights,
  gitattributes = "",
  files,
}: ReviewSizeInput): ReviewSize => {
  const isUnreviewed = createUnreviewedMatcher(gitattributes);

  const matchers = weights.map(({ coefficient, paths }) => ({
    expressions: paths.map(patternToRegExp),
    coefficient,
  }));

  const findCoefficient = (path: string) =>
    isUnreviewed(path)
      ? 0
      : (matchers.find(({ expressions }) =>
          expressions.some((expression) => expression.test(path))
        )?.coefficient ?? DEFAULT_COEFFICIENT);

  const scored = files.map(({ file, significantLines }) => {
    const coefficient = findCoefficient(file);

    return {
      coefficient,
      file,
      significantLines,
      score: roundToTenth(coefficient * significantLines),
    };
  });

  const score = roundToTenth(
    scored.reduce((sum, { score: fileScore }) => sum + fileScore, 0)
  );

  return { files: scored, label: labelReviewSize(score), score };
};

export interface ReviewSizeLabelInput {
  open: boolean;
  draft: boolean;
  /** The names of the labels it carries now. */
  labels: readonly string[];
}

/**
 * Why a pull request gets no `size/*` label from its score, or `undefined`
 * when it may get one. A label it already carries stays: its author, or
 * whoever judged the review load, knows more than the score does.
 */
export const findReviewSizeLabelRefusal = ({
  open,
  draft,
  labels,
}: ReviewSizeLabelInput): string | undefined => {
  if (!open) {
    return "it is not open";
  }

  if (draft) {
    return "it is a draft";
  }

  const existing = labels.find((name) =>
    name.toLowerCase().startsWith(SIZE_LABEL_PREFIX)
  );

  return existing === undefined
    ? undefined
    : `it is already labelled ${existing}`;
};
