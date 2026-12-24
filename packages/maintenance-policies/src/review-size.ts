/**
 * How much review the changes to the files that a pattern matches take,
 * per line. A pattern is written as in `.gitattributes`, from the
 * repository's root, except that it has no other wildcards than `*`, `**`,
 * and `?`.
 */
export interface ReviewSizeWeight {
  coefficient: number;
  patterns: readonly string[];
}

/**
 * What a repository's files weigh. The first match wins, so a specific kind
 * of file goes above the kind that would otherwise take it.
 */
export type ReviewSizeWeights = readonly ReviewSizeWeight[];

const PUBLIRA_WEIGHTS: ReviewSizeWeights = [
  {
    // Lock files: written by a tool, read by nobody.
    coefficient: 0,
    patterns: [
      "/pnpm-lock.yaml",
      "/mobile/pubspec.lock",
      "/skills-lock.json",
      "/.devcontainer/devcontainer-lock.json",
    ],
  },
  {
    coefficient: 0.2,
    patterns: [
      "/locales/*.json",
      // The vector sources of the committed images: what they are worth
      // reading for is the picture, not the markup. `assets/images.json` says
      // where an image is used, which is a decision, so it is not here.
      "/assets/**/*.svg",
      "**/fixtures/**",
      "**/testdata/**",
      "**/__snapshots__/**",
      "**/*.snap",
    ],
  },
  {
    coefficient: 0.3,
    patterns: ["**/*.md", "**/*.mdx", "**/*.txt", "/LICENSE"],
  },
  {
    coefficient: 0.5,
    patterns: [
      "**/*_test.go",
      "**/*.test.ts",
      "**/*.test.tsx",
      "**/*.spec.ts",
      "**/*.spec.tsx",
      "**/*_test.dart",
      "/e2e/**",
      "/mobile/test/**",
      "/mobile/integration_test/**",
    ],
  },
  {
    coefficient: 0.7,
    patterns: [
      "**/*.yml",
      "**/*.yaml",
      "**/*.json",
      "**/*.json5",
      "**/*.toml",
      "**/*.xml",
      "**/*.properties",
      "**/*.plist",
      "**/*.xcconfig",
    ],
  },
  // The formatter puts one attribute per line, so a component's props arrive
  // as lines that are each cheaper to read than a line of logic.
  { coefficient: 0.9, patterns: ["**/*.tsx"] },
  {
    coefficient: 1.5,
    patterns: ["/proto/**", "/db/migrations/**", "/db/query/**"],
  },
];

// By `owner/repo` in lower case, as GitHub ignores the case of both.
const WEIGHTS_BY_REPOSITORY: ReadonlyMap<string, ReviewSizeWeights> = new Map([
  ["publira/publira", PUBLIRA_WEIGHTS],
]);

/**
 * What a path that no pattern names weighs: an unfamiliar file is read line
 * by line, as source is.
 */
const DEFAULT_COEFFICIENT = 1;

/**
 * The weights of a repository's files, or `undefined` for a repository
 * without its own, which is not scored by another's.
 */
export const findReviewSizeWeights = ({
  owner,
  repo,
}: {
  owner: string;
  repo: string;
}): ReviewSizeWeights | undefined =>
  WEIGHTS_BY_REPOSITORY.get(`${owner}/${repo}`.toLowerCase());

/**
 * A `.gitattributes` pattern as a regular expression for a path from the
 * repository's root. One without a slash matches a name in any directory.
 * `path.matchesGlob` never lets `**` cross a directory whose name starts with
 * a dot, such as `.github`. Character classes and escapes are taken
 * literally.
 */
const patternToRegExp = (pattern: string): RegExp => {
  const anchored = pattern.includes("/")
    ? pattern.replace(/^\//u, "")
    : `**/${pattern}`;

  const source = anchored.replaceAll(
    /(?<=^|\/)\*\*\/|(?<=\/)\*\*$|\*+|[?.+^${}()|[\]\\]/gu,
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
      : [{ expression: patternToRegExp(pattern), states }];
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

  const matchers = weights.map(({ coefficient, patterns }) => ({
    expressions: patterns.map(patternToRegExp),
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
