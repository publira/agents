import { parseRootPackageJson } from "./root-package-json.ts";

/** The preset whose rules a repository adopts by depending on it. */
export const COMMITLINT_PRESET = "@publira/commitlint-config";

export interface SquashMessageInput {
  title: string;
  number: number;
  /** The pull request's description. */
  body: string;
}

/**
 * The message GitHub proposes for the squash commit of a pull request in a
 * repository that takes the title and the description for it. GitHub also
 * wraps the description and may add co-authors below it when it merges, which
 * this leaves out.
 */
export const composeSquashMessage = ({
  title,
  number,
  body,
}: SquashMessageInput): string =>
  `${title} (#${number})\n\n${body.replaceAll(/\r\n?/gu, "\n")}`.trimEnd();

export interface SquashCheckScopeInput {
  /**
   * The repository's squash merge settings, each `undefined` when GitHub does
   * not show it.
   */
  settings: {
    allowed?: boolean | undefined;
    title?: string | undefined;
    message?: string | undefined;
  };
  /** The default branch's root `package.json`, if it has one. */
  packageJson: string | undefined;
}

export type SquashCheckScope =
  | { result: "checked" }
  /** The preset's rules do not apply to the repository's squash commits. */
  | { result: "exempt"; reason: string }
  /** GitHub does not tell whether they do. */
  | { result: "unknown"; reason: string };

/**
 * Decides whether a repository's squash commits are held to the preset: its
 * root `package.json` depends on it, and its squash merges take the pull
 * request's title and description, which are what the check reads.
 */
export const evaluateSquashCheckScope = ({
  settings: { allowed, title, message },
  packageJson,
}: SquashCheckScopeInput): SquashCheckScope => {
  if (packageJson === undefined) {
    return {
      reason: "the default branch has no root package.json",
      result: "exempt",
    };
  }

  const parsed = parseRootPackageJson(packageJson);

  if ("reason" in parsed) {
    return { reason: parsed.reason, result: "exempt" };
  }

  if (!parsed.packageJson.dependencies.has(COMMITLINT_PRESET)) {
    return {
      reason: `the root package.json does not depend on ${COMMITLINT_PRESET}`,
      result: "exempt",
    };
  }

  if (allowed === undefined || title === undefined || message === undefined) {
    return {
      reason: "GitHub does not show the repository's squash merge settings",
      result: "unknown",
    };
  }

  if (!allowed) {
    return {
      reason: "the repository does not allow squash merges",
      result: "exempt",
    };
  }

  return title === "PR_TITLE" && message === "PR_BODY"
    ? { result: "checked" }
    : {
        reason: `the repository's squash merges take ${title} and ${message}, not the title and the description`,
        result: "exempt",
      };
};
