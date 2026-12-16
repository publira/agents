const MILLISECONDS_PER_MINUTE = 60_000;

/**
 * Why an entry is kept without asking the registry:
 *
 * - `unpinned`: the entry exempts every version, or a range or tag rather
 *   than exact versions. That is a standing decision, not a temporary one,
 *   or one the registry cannot settle.
 * - `other-registry`: the package installs from a registry other than the
 *   public npm registry, whose publish times the bot does not read.
 * - `unmatched`: the entry pins exact versions of a name pattern, and
 *   `pnpm-lock.yaml` lists no package it matches at those versions, or the
 *   repository has no lock file. The lock file is the only record of the
 *   packages a pattern stands for.
 */
export type ReleaseAgeExclusionKeepReason =
  | "other-registry"
  | "unmatched"
  | "unpinned";

/**
 * What to do with a `minimumReleaseAgeExclude` entry:
 *
 * - `keep`: the entry is not a temporary exemption of exact versions that the
 *   public npm registry can date; see {@link ReleaseAgeExclusionKeepReason}.
 * - `waiting`: a pinned version is still inside the release age window, so
 *   installing it still needs the exemption.
 * - `expired`: every pinned version is past the window. pnpm would install
 *   them without the entry, so it can be removed.
 * - `unknown`: a pinned version is not in the registry, so its age cannot be
 *   judged.
 */
export type ReleaseAgeExclusionVerdict =
  | { action: "keep"; reason: ReleaseAgeExclusionKeepReason }
  | { action: "waiting"; availableAt: Date }
  | { action: "expired"; availableAt: Date }
  | { action: "unknown"; missingVersions: string[] };

export interface ReleaseAgeExclusionTarget {
  /**
   * The package name, or a pattern such as `@oxlint/binding-*`, which stands
   * for the packages it matches.
   */
  name: string;
  /** The versions the entry pins. Empty when it exempts every version. */
  versions: readonly string[];
  /** The registry the package installs from. */
  registryUrl: string;
}

const PACKAGE_NAME =
  /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/u;

const EXACT_VERSION =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;

// A package name as the npm registry accepts it, which rules out patterns.
export const isPackageName = (name: string): boolean => PACKAGE_NAME.test(name);

const SCOPED_NAME = /^(?<scope>@[^/]+\/)(?<name>.+)$/u;

/**
 * A name pattern that pnpm accepts in an entry pinning versions, such as
 * `@oxlint/binding-*`. pnpm refuses `*` anywhere but in the name of a scoped
 * package: `oxlint-*@1.98.0`, or `@ox*` as the scope, fails its install.
 */
export const isPackageNamePattern = (pattern: string): boolean => {
  const groups = SCOPED_NAME.exec(pattern)?.groups;

  return (
    groups?.name?.includes("*") === true &&
    isPackageName(`${groups.scope}${groups.name.replaceAll("*", "a")}`)
  );
};

/** Whether a pattern matches a name, with `*` standing for any characters. */
export const matchesPackageNamePattern = (
  pattern: string,
  name: string
): boolean => {
  const [first = "", ...rest] = pattern.split("*");
  const last = rest.pop();

  if (last === undefined) {
    return name === pattern;
  }

  const end = name.length - last.length;

  if (end < first.length || !name.startsWith(first) || !name.endsWith(last)) {
    return false;
  }

  // Taking each part where it first occurs leaves the most room for the
  // parts after it.
  let index = first.length;

  for (const part of rest) {
    const found = name.indexOf(part, index);

    if (found === -1 || found + part.length > end) {
      return false;
    }

    index = found + part.length;
  }

  return true;
};

// An exact version, as semver defines it, rather than a range or a tag.
export const isExactVersion = (version: string): boolean =>
  EXACT_VERSION.test(version);

const isPublicNpmRegistry = (registryUrl: string): boolean => {
  try {
    const url = new URL(registryUrl);

    return (
      url.protocol === "https:" &&
      url.host === "registry.npmjs.org" &&
      url.pathname === "/"
    );
  } catch {
    return false;
  }
};

/**
 * Tells why an entry is kept whatever the registry says, or returns
 * `undefined` when the public npm registry can tell whether it expired: for
 * a name pattern, once each package it matches is judged on its own.
 */
export const findReleaseAgeExclusionKeepReason = ({
  name,
  versions,
  registryUrl,
}: ReleaseAgeExclusionTarget): ReleaseAgeExclusionKeepReason | undefined => {
  if (
    !(isPackageName(name) || isPackageNamePattern(name)) ||
    versions.length === 0 ||
    !versions.every(isExactVersion)
  ) {
    return "unpinned";
  }

  if (!isPublicNpmRegistry(registryUrl)) {
    return "other-registry";
  }

  return undefined;
};

export interface ReleaseAgeExclusionInput {
  /** The versions the entry pins. Empty when it exempts every version. */
  versions: readonly string[];
  /** When each version of the package was published. */
  publishTimes: ReadonlyMap<string, Date>;
  /** The workspace's `minimumReleaseAge`, in minutes. */
  minimumReleaseAge: number;
  now: Date;
}

export const evaluateReleaseAgeExclusion = ({
  versions,
  publishTimes,
  minimumReleaseAge,
  now,
}: ReleaseAgeExclusionInput): ReleaseAgeExclusionVerdict => {
  if (versions.length === 0) {
    return { action: "keep", reason: "unpinned" };
  }

  const publishedAt: number[] = [];
  const missingVersions: string[] = [];

  for (const version of versions) {
    const time = publishTimes.get(version);

    if (time === undefined) {
      missingVersions.push(version);
    } else {
      publishedAt.push(time.getTime());
    }
  }

  if (missingVersions.length > 0) {
    return { action: "unknown", missingVersions };
  }

  // The newest pinned version is the last to leave the window.
  const availableAt =
    Math.max(...publishedAt) + minimumReleaseAge * MILLISECONDS_PER_MINUTE;

  return {
    action: availableAt <= now.getTime() ? "expired" : "waiting",
    availableAt: new Date(availableAt),
  };
};

/**
 * Judges an entry that pins a name pattern from the verdicts of the packages
 * it matches. Removing the entry exempts none of them any more, so it expires
 * only when every one of them has, and the last to leave the window decides
 * when.
 */
export const combineReleaseAgeExclusionVerdicts = (
  verdicts: readonly ReleaseAgeExclusionVerdict[]
): ReleaseAgeExclusionVerdict => {
  if (verdicts.length === 0) {
    return { action: "keep", reason: "unmatched" };
  }

  const kept = verdicts.find((verdict) => verdict.action === "keep");

  if (kept !== undefined) {
    return kept;
  }

  const missingVersions = verdicts.flatMap((verdict) =>
    verdict.action === "unknown" ? verdict.missingVersions : []
  );

  if (missingVersions.length > 0) {
    return {
      action: "unknown",
      missingVersions: [...new Set(missingVersions)],
    };
  }

  const dated = verdicts.flatMap((verdict) =>
    verdict.action === "waiting" || verdict.action === "expired"
      ? [verdict]
      : []
  );

  const availableAt = new Date(
    Math.max(...dated.map((verdict) => verdict.availableAt.getTime()))
  );

  return dated.some((verdict) => verdict.action === "waiting")
    ? { action: "waiting", availableAt }
    : { action: "expired", availableAt };
};
