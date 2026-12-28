import type { Log } from "./log.ts";

/** What the deployment's environment lets the bot do. */
export interface Settings {
  /**
   * Every job evaluates and logs what it would do, but writes nothing to
   * GitHub.
   */
  dryRun: boolean;
  /**
   * Has GitHub merge the Renovate pull requests the bot approved. Off, the
   * bot still takes back an auto-merge it enabled before.
   */
  renovateAutoMerge: boolean;
}

interface Switch {
  variable: string;
  /** The value without the variable, or with it empty. */
  unset: boolean;
  /** The value when the variable holds neither `true` nor `false`. */
  invalid: boolean;
}

type Environment = Readonly<Record<string, string | undefined>>;

const readSwitch = (
  { variable, unset, invalid }: Switch,
  log: Log,
  env: Environment
) => {
  const value = env[variable] ?? "";

  if (value === "") {
    return unset;
  }

  if (value === "true" || value === "false") {
    return value === "true";
  }

  log("error", "Setting is invalid; using the safe value", {
    setting: variable,
    value: invalid,
  });

  return invalid;
};

/**
 * Reads the settings from the environment. Each variable is `true` or
 * `false`; without one, or with it empty, its default applies. Any other
 * value is logged as an error and read as the safe side, so a typo does not
 * pass for a decision: dry run on, auto-merge off.
 */
export const readSettings = (
  log: Log,
  env: Environment = process.env
): Settings => ({
  dryRun: readSwitch(
    { invalid: true, unset: false, variable: "DRY_RUN" },
    log,
    env
  ),
  renovateAutoMerge: readSwitch(
    { invalid: false, unset: false, variable: "RENOVATE_AUTO_MERGE" },
    log,
    env
  ),
});

/** Only the cleanup schedule needs to read its deployment kill switch. */
export const readBranchCleanupEnabled = (
  log: Log,
  env: Environment = process.env
): boolean =>
  readSwitch(
    { invalid: false, unset: false, variable: "BRANCH_CLEANUP_ENABLED" },
    log,
    env
  );
