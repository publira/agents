import { parseRootPackageJson } from "./root-package-json.ts";
import type { RootPackageJson } from "./root-package-json.ts";

/** The subject of the bot's commit of the automatic lint fixes. */
export const LINT_FIX_COMMIT_SUBJECT =
  "chore(lint): apply automatic fixes for the updated lint tools";

/** The package managers whose commands the bot runs the lint tools with. */
export type LintPackageManager = "npm" | "pnpm";

const isLintPackageManager = (name: string): name is LintPackageManager =>
  name === "npm" || name === "pnpm";

// The linter whose `check` and `fix` the bot runs.
const ULTRACITE = "ultracite";

export type LintSetupVerdict =
  | { result: "ultracite"; packageManager: LintPackageManager }
  | { result: "skipped"; reason: string };

/**
 * Reads which package manager a manifest declares, in the top-level
 * `packageManager`, in `devEngines.packageManager`, or in both when they
 * agree. The bot never guesses one, such as from a lock file.
 */
const readPackageManager = ({
  packageManager,
  devEnginesPackageManager,
}: Pick<RootPackageJson, "devEnginesPackageManager" | "packageManager">):
  | { name: LintPackageManager }
  | { reason: string } => {
  if (devEnginesPackageManager.kind === "malformed") {
    return { reason: "devEngines.packageManager is malformed" };
  }

  if (packageManager !== undefined) {
    const name = packageManager.split("@", 1)[0] ?? "";

    let devEnginesNames = [name];

    if (devEnginesPackageManager.kind === "single") {
      devEnginesNames = [devEnginesPackageManager.name];
    } else if (devEnginesPackageManager.kind === "list") {
      devEnginesNames = devEnginesPackageManager.names;
    }

    if (!devEnginesNames.includes(name)) {
      return {
        reason: `packageManager names ${packageManager}, but devEngines.packageManager names ${devEnginesNames.join(", ")}`,
      };
    }

    return isLintPackageManager(name)
      ? { name }
      : {
          reason: `packageManager names ${packageManager}, neither pnpm nor npm`,
        };
  }

  if (devEnginesPackageManager.kind === "absent") {
    return {
      reason:
        "the root package.json names no package manager in packageManager or devEngines.packageManager",
    };
  }

  // Corepack ignores a list, even of one entry, and would run a version of
  // its own choice instead of a declared one.
  if (devEnginesPackageManager.kind === "list") {
    return {
      reason:
        "devEngines.packageManager is a list, which does not settle on one package manager",
    };
  }

  const { name } = devEnginesPackageManager;

  return isLintPackageManager(name)
    ? { name }
    : {
        reason: `devEngines.packageManager names ${name}, neither pnpm nor npm`,
      };
};

/**
 * Reads how a repository lints from its root `package.json`: whether it
 * depends on ultracite, and which package manager it declares, which installs
 * it and runs it.
 */
export const readLintSetup = (source: string): LintSetupVerdict => {
  const parsed = parseRootPackageJson(source);

  if ("reason" in parsed) {
    return { reason: parsed.reason, result: "skipped" };
  }

  if (!parsed.packageJson.dependencies.has(ULTRACITE)) {
    return {
      reason: "the root package.json does not depend on ultracite",
      result: "skipped",
    };
  }

  const packageManager = readPackageManager(parsed.packageJson);

  return "reason" in packageManager
    ? { reason: packageManager.reason, result: "skipped" }
    : { packageManager: packageManager.name, result: "ultracite" };
};

/** A tool ultracite ran that a signal killed, as ultracite's output says. */
export interface KilledLintTool {
  /** The tool's name as ultracite reports it, such as `Oxlint`. */
  tool: string;
  /** The signal's name, such as `SIGABRT`, or `unknown`. */
  signal: string;
}

// The line that reports a tool killed by a signal: the message of the error
// ultracite throws, as Node.js prints an uncaught one. The source line of
// the throw, which Node.js prints before it with the placeholders of the
// message, starts with an indent and does not match.
const KILLED_TOOL_LINE =
  /^(?:Error: )?(?<tool>[A-Za-z][\w.-]*) was killed by signal (?<signal>SIG[A-Z0-9]+|unknown)\s*$/mu;

/**
 * Reads from the output of `ultracite check` or `ultracite fix` whether a
 * tool it ran was killed by a signal, such as oxlint aborting on a panic.
 * ultracite exits with 1 then, as it does when findings remain, so only the
 * output tells a crashed tool from findings.
 */
export const readKilledLintTool = (
  output: string
): KilledLintTool | undefined => {
  const groups = KILLED_TOOL_LINE.exec(output)?.groups;

  return groups === undefined
    ? undefined
    : { signal: groups.signal ?? "unknown", tool: groups.tool ?? "" };
};

// The files a lint fix has no reason to change, by name in any directory.
const REFUSED_FILE_NAMES = new Set([
  "npm-shrinkwrap.json",
  "package-lock.json",
  "package.json",
  "pnpm-lock.yaml",
]);

const GITHUB_DIRECTORY = ".github/";

/**
 * Whether a lint fix may not change a path: a lock file, a `package.json`,
 * or anything under `.github/`.
 */
export const isLintFixRefusedPath = (path: string): boolean =>
  path.startsWith(GITHUB_DIRECTORY) ||
  REFUSED_FILE_NAMES.has(path.slice(path.lastIndexOf("/") + 1));

/**
 * The subject of the bot's commit of the fixes a model made to the findings
 * the automatic fix leaves.
 */
export const LINT_FINDINGS_FIX_COMMIT_SUBJECT =
  "chore(lint): fix findings for the updated lint tools";

// The lint configuration, by file name in any directory. A model that
// changes it turns a rule off rather than fixing what the rule finds.
const LINT_CONFIGURATION_FILE_NAMES = [
  /^oxlint\.config\./u,
  /^oxfmt\.config\./u,
  /^\.oxlintrc/u,
  /^\.oxfmtrc/u,
  /^\.prettierignore$/u,
];

/**
 * Whether a model's fix of the findings may not change a path: one that
 * {@link isLintFixRefusedPath} refuses, or the lint configuration.
 */
export const isLintFindingsFixRefusedPath = (path: string): boolean => {
  const name = path.slice(path.lastIndexOf("/") + 1);

  return (
    isLintFixRefusedPath(path) ||
    LINT_CONFIGURATION_FILE_NAMES.some((pattern) => pattern.test(name))
  );
};

// The comments that turn a finding off instead of fixing it.
const SUPPRESSIONS = [
  "eslint-disable",
  "oxlint-disable",
  "oxfmt-ignore",
  "prettier-ignore",
  "biome-ignore",
  "@ts-ignore",
  "@ts-expect-error",
  "@ts-nocheck",
];

/** A line a fix adds to a file. */
export interface AddedLine {
  path: string;
  /** Its number in the fixed file, from 1. */
  lineNumber: number;
  text: string;
}

export interface LintFindingsFixInput {
  /** Whether `ultracite check` passes after the fix. */
  checkPassed: boolean;
  /** The files the fix changes against the head. */
  paths: readonly string[];
  /** The lines the fix adds against the head. */
  addedLines: readonly AddedLine[];
}

export type LintFindingsFixVerdict =
  | { result: "accepted" }
  | {
      result: "refused";
      reason: string;
      /** The files the fix may not change. */
      refusedPaths: string[];
      /** The added lines that turn a finding off. */
      suppressions: AddedLine[];
    };

/**
 * Decides whether the bot commits a model's fix of the findings the automatic
 * fix leaves: it changes something, leaves alone the files a lint fix has no
 * reason to change and the lint configuration, adds no comment that turns a
 * finding off, and `ultracite check` passes after it.
 */
export const evaluateLintFindingsFix = ({
  checkPassed,
  paths,
  addedLines,
}: LintFindingsFixInput): LintFindingsFixVerdict => {
  const refusedPaths = paths.filter(isLintFindingsFixRefusedPath);

  const suppressions = addedLines.filter(({ text }) =>
    SUPPRESSIONS.some((suppression) => text.includes(suppression))
  );

  const refuse = (reason: string): LintFindingsFixVerdict => ({
    reason,
    refusedPaths,
    suppressions,
    result: "refused",
  });

  if (paths.length === 0) {
    return refuse("the model changed nothing");
  }

  if (refusedPaths.length > 0) {
    return refuse(
      "the model changed a lock file, a package.json, a file under .github, or the lint configuration"
    );
  }

  if (suppressions.length > 0) {
    return refuse("the model added comments that turn findings off");
  }

  if (!checkPassed) {
    return refuse("`ultracite check` still fails after the model's changes");
  }

  return { result: "accepted" };
};
