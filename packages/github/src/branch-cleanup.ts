import type { Octokit } from "@octokit/rest";
import { z } from "zod";

import type { RepositoryName } from "./repository-name.ts";
import { requestFailure } from "./request-error.ts";

const oid = z.string().regex(/^[a-f0-9]{40}$/u);
const ZERO_OID = "0".repeat(40);
const HEADS = "refs/heads/";
const BACKUPS = "refs/chachamaru/branch-backups/";

const branchSchema = z.object({
  name: z.string().min(1),
  commit: z.object({ sha: oid }),
});

const activitySchema = z.object({
  after: oid,
  id: z.int().positive(),
  ref: z.string(),
  timestamp: z.iso.datetime({ offset: true }),
});

export interface CleanupBranchTip {
  name: string;
  sha: string;
}

export interface BranchCleanupActivity {
  id: number;
  at: string;
  headSha: string;
}

export interface CleanupRepositoryState {
  id: string;
  isArchived: boolean;
  defaultBranch: CleanupBranchTip | null;
}

export interface BranchCleanupState extends CleanupRepositoryState {
  sha: string | null;
  hasOpenPullRequest: boolean;
  deletionRestricted: boolean;
}

interface Options extends RepositoryName {
  signal: AbortSignal;
}

interface BranchOptions extends Options {
  branch: string;
}

const defaultRef = z.object({
  name: z.string().min(1),
  target: z.object({ oid, __typename: z.literal("Commit") }),
});

const repoSchema = z.object({
  id: z.string().min(1),
  isArchived: z.boolean(),
  defaultBranchRef: defaultRef.nullable(),
});

const REPOSITORY_FIELDS =
  "id isArchived defaultBranchRef { name target { oid __typename } }";

const repositoryState = ({
  id,
  isArchived,
  defaultBranchRef,
}: z.infer<typeof repoSchema>): CleanupRepositoryState => ({
  defaultBranch:
    defaultBranchRef === null
      ? null
      : { name: defaultBranchRef.name, sha: defaultBranchRef.target.oid },
  id,
  isArchived,
});

export const getCleanupRepository = async (
  octokit: Octokit,
  { owner, repo, signal }: Options
): Promise<CleanupRepositoryState> => {
  const response = await octokit.graphql(
    `query ($owner: String!, $repo: String!) {
      repository(owner: $owner, name: $repo) { ${REPOSITORY_FIELDS} }
    }`,
    { owner, repo, request: { signal } }
  );

  return repositoryState(
    z.object({ repository: repoSchema }).parse(response).repository
  );
};

export const listCleanupBranchTips = async (
  octokit: Octokit,
  { owner, repo, signal }: Options
): Promise<CleanupBranchTip[]> => {
  const data = await octokit.paginate(octokit.rest.repos.listBranches, {
    owner,
    repo,
    per_page: 100,
    request: { signal },
  });

  const branches = z.array(branchSchema).parse(data);

  if (new Set(branches.map(({ name }) => name)).size !== branches.length) {
    throw new Error("Branch list changed during pagination");
  }

  return branches.map(({ name, commit }) => ({ name, sha: commit.sha }));
};

const toActivity = (
  entry: z.infer<typeof activitySchema>
): BranchCleanupActivity => ({
  at: entry.timestamp,
  headSha: entry.after,
  id: entry.id,
});

/** Keep the newest activity for each requested ref, across the repository's cursor pages. */
export const listCleanupActivity = async (
  octokit: Octokit,
  { owner, repo, signal, branches }: Options & { branches: readonly string[] }
): Promise<Map<string, BranchCleanupActivity>> => {
  const pending = new Set(branches.map((branch) => HEADS + branch));
  const activity = new Map<string, BranchCleanupActivity>();

  for await (const { data } of octokit.paginate.iterator(
    octokit.rest.repos.listActivities,
    {
      owner,
      repo,
      direction: "desc",
      per_page: 100,
      request: { signal },
    }
  )) {
    for (const entry of z.array(activitySchema).parse(data)) {
      if (pending.delete(entry.ref)) {
        activity.set(entry.ref.slice(HEADS.length), toActivity(entry));
      }
    }

    if (pending.size === 0) {
      break;
    }
  }

  return activity;
};

export const getCleanupActivity = async (
  octokit: Octokit,
  { owner, repo, branch, signal }: BranchOptions
): Promise<BranchCleanupActivity | undefined> => {
  const ref = HEADS + branch;

  const { data } = await octokit.rest.repos.listActivities({
    owner,
    ref,
    repo,
    direction: "desc",
    per_page: 1,
    request: { signal },
  });

  const [latest] = z.array(activitySchema).max(1).parse(data);

  if (latest !== undefined && latest.ref !== ref) {
    throw new Error("GitHub returned activity for a different ref");
  }

  return latest === undefined ? undefined : toActivity(latest);
};

const deletionRule = z.object({ allowsDeletions: z.boolean() }).nullable();
const count = z.object({ totalCount: z.int().nonnegative() });

const branchStateSchema = z.object({
  repository: repoSchema.extend({
    pullRequests: count,
    ref: defaultRef
      .extend({
        associatedPullRequests: count,
        branchProtectionRule: deletionRule,
        refUpdateRule: deletionRule,
      })
      .nullable(),
  }),
});

const readLegacyProtection = async (
  octokit: Octokit,
  { owner, repo, branch, signal }: BranchOptions,
  sha: string,
  hasClassicRule: boolean
) => {
  try {
    const { data } = await octokit.rest.repos.getBranch({
      branch,
      owner,
      repo,
      request: { signal },
    });

    const legacy = branchSchema
      .extend({
        protection: z.object({ enabled: z.boolean() }),
      })
      .parse(data);

    return (
      legacy.name === branch &&
      legacy.commit.sha === sha &&
      (!legacy.protection.enabled || hasClassicRule)
    );
  } catch (error) {
    if (requestFailure.safeParse(error).data?.status === 404) {
      return false;
    }

    throw error;
  }
};

const hasDeletionRuleset = async (
  octokit: Octokit,
  { owner, repo, branch, signal }: BranchOptions
) => {
  const rules = await octokit.paginate(octokit.rest.repos.getBranchRules, {
    branch,
    owner,
    repo,
    per_page: 100,
    request: { signal },
  });

  return z
    .array(z.object({ type: z.string().min(1) }))
    .parse(rules)
    .some(({ type }) => type === "deletion");
};

/** Check both PR directions and both sources of branch deletion restrictions. */
export const getBranchCleanupState = async (
  octokit: Octokit,
  options: BranchOptions
): Promise<BranchCleanupState> => {
  const { owner, repo, branch, signal } = options;

  const response = await octokit.graphql(
    `query ($owner: String!, $repo: String!, $branch: String!, $ref: String!) {
      repository(owner: $owner, name: $repo) {
        ${REPOSITORY_FIELDS}
        pullRequests(baseRefName: $branch, first: 1, states: [OPEN]) { totalCount }
        ref(qualifiedName: $ref) {
          name
          target { oid __typename }
          associatedPullRequests(first: 1, states: [OPEN]) { totalCount }
          branchProtectionRule { allowsDeletions }
          refUpdateRule { allowsDeletions }
        }
      }
    }`,
    { branch, owner, repo, ref: HEADS + branch, request: { signal } }
  );

  const { repository } = branchStateSchema.parse(response);
  const { ref } = repository;

  const state = {
    ...repositoryState(repository),
    hasOpenPullRequest:
      repository.pullRequests.totalCount > 0 ||
      (ref?.associatedPullRequests.totalCount ?? 0) > 0,
    sha: ref?.target.oid ?? null,
  };

  if (
    ref === null ||
    ref.name !== branch ||
    state.hasOpenPullRequest ||
    ref.branchProtectionRule?.allowsDeletions === false ||
    ref.refUpdateRule?.allowsDeletions === false
  ) {
    return { ...state, deletionRestricted: true };
  }

  const [legacyKnown, rulesetBlocks] = await Promise.all([
    readLegacyProtection(
      octokit,
      options,
      ref.target.oid,
      ref.branchProtectionRule !== null
    ),
    hasDeletionRuleset(octokit, options),
  ]);

  return { ...state, deletionRestricted: !legacyKnown || rulesetBlocks };
};

/** Pin the comparison to commit IDs and reject an incomplete answer. */
export const isCleanupTipReachable = async (
  octokit: Octokit,
  {
    owner,
    repo,
    signal,
    sha,
    defaultSha,
  }: Options & { sha: string; defaultSha: string }
): Promise<boolean> => {
  if (sha === defaultSha) {
    return true;
  }

  const { data } = await octokit.rest.repos.compareCommitsWithBasehead({
    owner,
    repo,
    basehead: `${sha}...${defaultSha}`,
    per_page: 1,
    request: { signal },
  });

  const status = z
    .enum(["identical", "ahead", "behind", "diverged"])
    .parse(data.status);

  return status === "identical" || status === "ahead";
};

export const cleanupBackupRef = ({
  id,
  headSha,
}: BranchCleanupActivity): string => `${BACKUPS}${id}-${headSha}`;

interface GuardedCleanupOptions {
  repositoryId: string;
  branch: string;
  sha: string;
  backupRef: string | undefined;
  signal: AbortSignal;
}

/**
 * GitHub checks beforeOid and applies all updates atomically. A failed backup
 * creation leaves the branch intact. No force or unconditional delete.
 */
export const deleteCleanupBranch = async (
  octokit: Octokit,
  { repositoryId, branch, sha, backupRef, signal }: GuardedCleanupOptions
): Promise<void> => {
  signal.throwIfAborted();
  oid.parse(sha);

  if (sha === ZERO_OID) {
    throw new Error("Missing branch SHA for guarded deletion");
  }

  const refUpdates = [
    { afterOid: ZERO_OID, beforeOid: sha, name: HEADS + branch },
  ];

  if (backupRef !== undefined) {
    if (!backupRef.startsWith(BACKUPS)) {
      throw new Error("Invalid branch cleanup backup namespace");
    }

    refUpdates.unshift({ afterOid: sha, beforeOid: ZERO_OID, name: backupRef });
  }

  const response = await octokit.graphql(
    `mutation ($input: UpdateRefsInput!) {
      updateRefs(input: $input) { clientMutationId }
    }`,
    { input: { refUpdates, repositoryId }, request: { signal } }
  );

  z.object({
    updateRefs: z.object({ clientMutationId: z.string().nullable() }),
  }).parse(response);
};
