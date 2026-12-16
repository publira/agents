import {
  readOptionalRepositoryFile,
  readRepositoryFile,
} from "@publira/github";
import type { Octokit } from "@publira/github";
import {
  combineReleaseAgeExclusionVerdicts,
  evaluateReleaseAgeExclusion,
  findReleaseAgeExclusionKeepReason,
  isPackageNamePattern,
  matchesPackageNamePattern,
} from "@publira/maintenance-policies";
import type { ReleaseAgeExclusionVerdict } from "@publira/maintenance-policies";
import { fetchPublishTimes } from "@publira/npm-registry";
import type { RegistryOptions } from "@publira/npm-registry";
import {
  listLockedPackageVersions,
  parsePackageSelector,
  parseWorkspaceManifest,
  resolvePackageRegistry,
} from "@publira/pnpm-workspace";
import type { WorkspaceManifest } from "@publira/pnpm-workspace";

export interface CheckReleaseAgeExclusionsOptions {
  octokit: Octokit;
  owner: string;
  repo: string;
  /** A branch, tag, or commit. Defaults to the default branch. */
  ref?: string;
  registry?: RegistryOptions;
  now?: Date;
}

export interface ReleaseAgeExclusionReport {
  /** The entry as `minimumReleaseAgeExclude` lists it. */
  selector: string;
  verdict: ReleaseAgeExclusionVerdict;
}

export interface JudgeReleaseAgeExclusionsOptions {
  manifest: WorkspaceManifest;
  /** The repository's `.npmrc`, which can send a scope to another registry. */
  npmrc: string | undefined;
  /**
   * Reads the repository's `pnpm-lock.yaml`, or `undefined` when it has
   * none. It is read only for an entry that pins versions of a name pattern.
   */
  readLockfile: () => Promise<string | undefined>;
  registry?: RegistryOptions;
  now: Date;
}

const selectorOf = (selector: string) => {
  try {
    return parsePackageSelector(selector);
  } catch {
    // pnpm would reject it; it is no temporary exemption either way.
    return { name: selector, versions: [] };
  }
};

/**
 * Judges every `minimumReleaseAgeExclude` entry of a workspace manifest. Only
 * the entries that pin exact versions of packages from the public npm
 * registry are looked up there. An entry that pins versions of a name
 * pattern, such as `@oxlint/binding-*@1.98.0`, stands for the packages
 * `pnpm-lock.yaml` lists at those versions, and is judged by all of them.
 */
export const judgeReleaseAgeExclusions = ({
  manifest,
  npmrc,
  readLockfile,
  registry,
  now,
}: JudgeReleaseAgeExclusionsOptions): Promise<ReleaseAgeExclusionReport[]> => {
  // Several entries can pin versions of the same package.
  const publishTimesByName = new Map<string, Promise<Map<string, Date>>>();

  const getPublishTimes = (name: string) => {
    let publishTimes = publishTimesByName.get(name);

    if (publishTimes === undefined) {
      publishTimes = fetchPublishTimes(name, registry);
      publishTimesByName.set(name, publishTimes);
    }

    return publishTimes;
  };

  let lockedVersions: Promise<Map<string, Set<string>>> | undefined;

  const getLockedVersions = () => {
    lockedVersions ??= readLockfile().then((source) =>
      source === undefined ? new Map() : listLockedPackageVersions(source)
    );

    return lockedVersions;
  };

  const judge = async (name: string, versions: readonly string[]) =>
    evaluateReleaseAgeExclusion({
      minimumReleaseAge: manifest.minimumReleaseAge,
      publishTimes: await getPublishTimes(name),
      now,
      versions,
    });

  // Each package the pattern matches, at the pinned versions the lock file
  // holds it at.
  const judgePattern = async (pattern: string, versions: readonly string[]) =>
    combineReleaseAgeExclusionVerdicts(
      await Promise.all(
        [...(await getLockedVersions())].flatMap(([name, locked]) => {
          const pinned = versions.filter((version) => locked.has(version));

          return matchesPackageNamePattern(pattern, name) && pinned.length > 0
            ? [judge(name, pinned)]
            : [];
        })
      )
    );

  return Promise.all(
    manifest.minimumReleaseAgeExclude.map(
      async (selector): Promise<ReleaseAgeExclusionReport> => {
        const { name, versions } = selectorOf(selector);

        const reason = findReleaseAgeExclusionKeepReason({
          registryUrl: resolvePackageRegistry(name, { manifest, npmrc }),
          name,
          versions,
        });

        if (reason !== undefined) {
          return { selector, verdict: { action: "keep", reason } };
        }

        return {
          selector,
          verdict: isPackageNamePattern(name)
            ? await judgePattern(name, versions)
            : await judge(name, versions),
        };
      }
    )
  );
};

/**
 * Reports which `minimumReleaseAgeExclude` entries in a repository's
 * `pnpm-workspace.yaml` are still needed. It only reads: the repository is
 * left unchanged.
 */
export const checkReleaseAgeExclusions = async ({
  octokit,
  owner,
  repo,
  ref,
  registry,
  now = new Date(),
}: CheckReleaseAgeExclusionsOptions): Promise<ReleaseAgeExclusionReport[]> => {
  const [manifest, npmrc] = await Promise.all([
    readRepositoryFile(octokit, {
      path: "pnpm-workspace.yaml",
      owner,
      ref,
      repo,
    }),
    readOptionalRepositoryFile(octokit, { path: ".npmrc", owner, ref, repo }),
  ]);

  return judgeReleaseAgeExclusions({
    manifest: parseWorkspaceManifest(manifest),
    readLockfile: () =>
      readOptionalRepositoryFile(octokit, {
        path: "pnpm-lock.yaml",
        owner,
        ref,
        repo,
      }),
    now,
    npmrc,
    registry,
  });
};
