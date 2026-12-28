import {
  BRANCH_CLEANUP_CONFIG_PATH,
  BRANCH_CLEANUP_CONFIG_SCHEMA_URL,
  parseBranchCleanupConfig,
} from "./branch-cleanup.ts";
import {
  parseRegenerationConfig,
  REGENERATION_CONFIG_PATH,
  REGENERATION_CONFIG_SCHEMA_URL,
} from "./regeneration.ts";
import {
  parseReviewSizeConfig,
  REVIEW_SIZE_CONFIG_PATH,
  REVIEW_SIZE_CONFIG_SCHEMA_URL,
} from "./review-size.ts";

/** Where a repository configures the bot. */
export const CONFIG_DIRECTORY = ".chachamaru/";

/**
 * The largest file under {@link CONFIG_DIRECTORY} that is parsed when a pull
 * request changes it. Anyone who can open one writes that file, and a parser's
 * work grows faster than its input.
 */
export const MAX_CONFIG_FILE_BYTES = 65_536;

// A parser names every field that is wrong, and GitHub refuses a review whose
// body is over 65,536 characters.
const MAX_REASON_LENGTH = 2000;

interface ConfigFile {
  /** The parser of the job that reads the file. */
  parse: (
    source: string
  ) => { result: "valid" } | { result: "invalid"; reason: string };
  /** Where the file's JSON Schema is served. */
  schemaUrl: string;
}

const CONFIG_FILES: ReadonlyMap<string, ConfigFile> = new Map([
  [
    BRANCH_CLEANUP_CONFIG_PATH,
    {
      parse: parseBranchCleanupConfig,
      schemaUrl: BRANCH_CLEANUP_CONFIG_SCHEMA_URL,
    },
  ],
  [
    REGENERATION_CONFIG_PATH,
    {
      parse: parseRegenerationConfig,
      schemaUrl: REGENERATION_CONFIG_SCHEMA_URL,
    },
  ],
  [
    REVIEW_SIZE_CONFIG_PATH,
    { parse: parseReviewSizeConfig, schemaUrl: REVIEW_SIZE_CONFIG_SCHEMA_URL },
  ],
]);

/** The files under {@link CONFIG_DIRECTORY} that the bot reads. */
export const CONFIG_FILE_PATHS: readonly string[] = [...CONFIG_FILES.keys()];

/** Whether a path is a file under {@link CONFIG_DIRECTORY} the bot reads. */
export const isConfigFilePath = (path: string): boolean =>
  CONFIG_FILES.has(path);

/**
 * Whether a path is a file under {@link CONFIG_DIRECTORY} the bot does not
 * know, such as a misspelled one.
 */
export const isUnknownConfigFilePath = (path: string): boolean =>
  path.startsWith(CONFIG_DIRECTORY) && !isConfigFilePath(path);

/** A file the bot knows, as a pull request leaves it at its head. */
export type ConfigFileReading = { path: string } & (
  | { result: "file"; source: string }
  | { result: "missing" }
  | { result: "not-a-file" }
  | { result: "too-large"; size: number }
);

export interface InvalidConfigFile {
  path: string;
  /** Why the file is invalid. It can quote the file. */
  reason: string;
  schemaUrl: string;
}

export interface ConfigFilesInput {
  /** Whether the pull request is open. */
  open: boolean;
  /** Whether it is a draft, which is reviewed once ready. */
  draft: boolean;
  /**
   * How many files it changes. GitHub lists at most 3,000 of them, so
   * `listedFileCount` can fall short of this.
   */
  changedFileCount: number;
  listedFileCount: number;
  /** The files the bot knows among those it changes and does not delete. */
  configFiles: readonly ConfigFileReading[];
}

export type ConfigFilesVerdict =
  /** The state is unknown or not to be reviewed: change no review. */
  | { action: "leave"; reason: string }
  /** Nothing to correct: an earlier change request no longer applies. */
  | { action: "clear"; reason: string }
  | { action: "request"; invalid: InvalidConfigFile[] };

const truncate = (reason: string) =>
  reason.length > MAX_REASON_LENGTH
    ? `${reason.slice(0, MAX_REASON_LENGTH).toWellFormed()}…`
    : reason;

const findInvalidity = (
  reading: ConfigFileReading,
  { parse }: ConfigFile
): string | undefined => {
  switch (reading.result) {
    case "missing": {
      return undefined;
    }

    case "not-a-file": {
      return `${reading.path} is not a file`;
    }

    case "too-large": {
      return `${reading.path} is ${reading.size} bytes, over the limit of ${MAX_CONFIG_FILE_BYTES}`;
    }

    default: {
      const parsed = parse(reading.source);

      return parsed.result === "invalid" ? truncate(parsed.reason) : undefined;
    }
  }
};

/**
 * Decides whether the files under {@link CONFIG_DIRECTORY} that a pull request
 * changes are valid as it leaves them. Each is read by the parser of the job
 * that uses it, so the review and the job cannot disagree. A file it deletes
 * turns its job off on purpose.
 */
export const evaluateConfigFiles = ({
  open,
  draft,
  changedFileCount,
  listedFileCount,
  configFiles,
}: ConfigFilesInput): ConfigFilesVerdict => {
  if (!open) {
    return { action: "leave", reason: "it is not open" };
  }

  if (draft) {
    return { action: "leave", reason: "it is a draft" };
  }

  const invalid = configFiles.flatMap((reading): InvalidConfigFile[] => {
    const file = CONFIG_FILES.get(reading.path);

    const reason =
      file === undefined ? undefined : findInvalidity(reading, file);

    return file === undefined || reason === undefined
      ? []
      : [{ path: reading.path, schemaUrl: file.schemaUrl, reason }];
  });

  if (invalid.length > 0) {
    return { action: "request", invalid };
  }

  if (listedFileCount < changedFileCount) {
    return {
      action: "leave",
      reason: `GitHub lists only ${listedFileCount} of its ${changedFileCount} changed files`,
    };
  }

  // A push between the two reads; its own event evaluates the new head.
  const missing = configFiles.find(({ result }) => result === "missing");

  if (missing !== undefined) {
    return {
      action: "leave",
      reason: `the head does not hold ${missing.path}, which GitHub lists as changed`,
    };
  }

  return {
    action: "clear",
    reason:
      configFiles.length === 0
        ? `it changes no file under ${CONFIG_DIRECTORY} that the bot reads`
        : `every file under ${CONFIG_DIRECTORY} that it changes is valid`,
  };
};
