import { parse } from "yaml";
import { z } from "zod";

import { matchesAnyPathPattern } from "./regeneration.ts";

export const BRANCH_CLEANUP_CONFIG_PATH = ".chachamaru/branch-cleanup.yml";

export const BRANCH_CLEANUP_CONFIG_SCHEMA_URL =
  "https://chachamaru.publira.dev/schemas/branch-cleanup/v1.json";

const DAY_MS = 86_400_000;

const configSchema = z.strictObject({
  exclude: z
    .array(z.string().regex(/^[^\s*]+(?:\/\*\*)?$/u))
    .default([])
    .describe("Exact branch names or prefixes ending in /**."),
  inactiveDays: z.int().min(1).max(365).default(7),
  issueRepositories: z
    .array(z.string().regex(/^[\w-]{1,100}\/(?!\.{1,2}$)[\w.-]{1,100}$/u))
    .describe(
      "All other repositories whose issues may link to these branches. Use [] for same-repository issues only."
    ),
});

export const BRANCH_CLEANUP_CONFIG_JSON_SCHEMA: z.core.JSONSchema.JSONSchema = {
  ...z.toJSONSchema(configSchema, { io: "input" }),
  $id: BRANCH_CLEANUP_CONFIG_SCHEMA_URL,
};

export interface BranchCleanupConfig {
  exclude: string[];
  inactiveDays: number;
  issueRepositories: string[];
}

export type BranchCleanupConfigResult =
  | { result: "valid"; config: BranchCleanupConfig }
  | { result: "invalid"; reason: string };

export const parseBranchCleanupConfig = (
  source: string
): BranchCleanupConfigResult => {
  try {
    const parsed = configSchema.safeParse(parse(source));

    return parsed.success
      ? { config: parsed.data, result: "valid" }
      : { reason: z.prettifyError(parsed.error), result: "invalid" };
  } catch {
    return {
      reason: "Branch cleanup configuration must be valid YAML",
      result: "invalid",
    };
  }
};

export interface CleanupActivity {
  id: number;
  at: string;
  headSha: string;
}

export interface BranchCleanupEvidence {
  config: BranchCleanupConfig;
  now: number;
  defaultBranch: string;
  branch: string;
  sha: string;
  activity: CleanupActivity | undefined;
}

export const branchCleanupExclusion = ({
  config,
  defaultBranch,
  branch,
}: Pick<BranchCleanupEvidence, "config" | "defaultBranch" | "branch">):
  | string
  | undefined => {
  if (branch === defaultBranch) {
    return "default-branch";
  }

  if (matchesAnyPathPattern(config.exclude, branch)) {
    return "configured-exclusion";
  }
};

export const branchCleanupSkipReason = (
  evidence: BranchCleanupEvidence
): string | undefined => {
  const excluded = branchCleanupExclusion(evidence);

  if (excluded !== undefined) {
    return excluded;
  }

  const { activity, config, now, sha } = evidence;

  const lastActivity =
    activity === undefined ? Number.NaN : Date.parse(activity.at);

  if (activity?.headSha !== sha || !Number.isFinite(lastActivity)) {
    return "missing-matching-activity";
  }

  if (lastActivity > now - config.inactiveDays * DAY_MS) {
    return "recent-activity";
  }
};
