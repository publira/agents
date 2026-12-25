import {
  COMMITLINT_PRESET,
  CONFIG_DIRECTORY,
  evaluateAgentDisclosures,
  evaluateConfigFiles,
  evaluateTrailerTrim,
  formatAgentDisclosure,
  formatBotCommand,
} from "@publira/maintenance-policies";
import type {
  AgentDisclosure,
  AgentDisclosureVerdict,
  InvalidConfigFile,
} from "@publira/maintenance-policies";

import { codeBlock } from "#sandbox/code-block.ts";

import type { ReviewedPullRequest } from "./read-reviewed-pull-request.ts";
import type { SquashCommitReading } from "./read-squash-commit.ts";

/**
 * What the bot's one request for changes starts with, whatever its grounds
 * are, unlike its other reviews. It is named after the first ground the bot
 * had: requests it submitted then still stand, and GitHub keeps the dismissed
 * ones.
 */
export const CHANGE_REQUEST_MARKER = "<!-- chachamaru:agent-disclosures -->";

// Each starts a section below the ones above it, if any: that of the squash
// commit, and last that of the files.
const SQUASH_COMMIT_SEPARATOR = "\n\n<!-- chachamaru:squash-commit -->\n\n";
const CONFIG_FILES_SEPARATOR = "\n\n<!-- chachamaru:config-files -->\n\n";

/** The reasons for which the bot requests changes. */
export type ChangeRequestGroundName =
  | "agent-disclosures"
  | "squash-commit"
  | "config-files";

/** What a request for changes says on each ground it is made on. */
export type ChangeRequestSections = Partial<
  Record<ChangeRequestGroundName, string>
>;

/** Writes the body of the bot's request for changes. */
export const formatChangeRequest = (sections: ChangeRequestSections): string =>
  [
    CHANGE_REQUEST_MARKER,
    ...(sections["agent-disclosures"] === undefined
      ? []
      : ["\n\n", sections["agent-disclosures"]]),
    ...(sections["squash-commit"] === undefined
      ? []
      : [SQUASH_COMMIT_SEPARATOR, sections["squash-commit"]]),
    ...(sections["config-files"] === undefined
      ? []
      : [CONFIG_FILES_SEPARATOR, sections["config-files"]]),
  ].join("");

/** Splits a text at the first separator in it, if any. */
const splitAt = (
  text: string,
  separator: string
): [string, string | undefined] => {
  const index = text.indexOf(separator);

  return index === -1
    ? [text, undefined]
    : [text.slice(0, index), text.slice(index + separator.length)];
};

/**
 * Reads the sections back from the body of a request for changes. Nothing in
 * the sections of the disclosures and the squash commit, which quote single
 * lines only, can pass for a separator, and what follows the first one of the
 * files all belongs to them.
 */
export const readChangeRequest = (body: string): ChangeRequestSections => {
  const text = body
    // GitHub may store a body with other line endings than it was sent.
    .replaceAll("\r\n", "\n")
    .slice(CHANGE_REQUEST_MARKER.length);

  const [messages, configFiles] = splitAt(text, CONFIG_FILES_SEPARATOR);

  const [disclosures, squashCommit] = splitAt(
    messages,
    SQUASH_COMMIT_SEPARATOR
  );

  return {
    ...(disclosures.trim() !== "" && {
      "agent-disclosures": disclosures.trim(),
    }),
    ...(squashCommit !== undefined && { "squash-commit": squashCommit.trim() }),
    ...(configFiles !== undefined && { "config-files": configFiles.trim() }),
  };
};

export type ChangeRequestVerdict =
  /** The state is unknown or not to be reviewed: leave what the review says. */
  | { action: "leave"; reason: string }
  /** Nothing to correct on this ground. */
  | { action: "clear"; reason: string }
  | {
      action: "request";
      reason: string;
      /** Why the bot does not approve the pull request either. */
      objection: string;
      /** What the review says on this ground. */
      section: string;
    };

type Mismatch = Extract<AgentDisclosureVerdict, { action: "request" }>;

// The values come from commit messages and the body, so they are shown in
// code blocks only, where they are neither markup nor mentions.
const trailers = (disclosures: readonly AgentDisclosure[]) =>
  codeBlock(disclosures.map(formatAgentDisclosure).join("\n"), "text");

const disclosuresSection = (
  { expected, missing, misplaced, unexpected }: Mismatch,
  // The command that trims the description, when it would.
  trimCommand: string | undefined
) => {
  const discrepancies: [string, AgentDisclosure[]][] = [
    ["Its commits disclose these, but the description does not:", missing],
    [
      "The description names these, but not in the block of trailers that ends it, after a blank line:",
      misplaced,
    ],
    [
      "The description ends with these, but no commit discloses them:",
      unexpected,
    ],
  ];

  return [
    "The `Assisted-by` trailers at the end of this pull request's description differ from those of its commits. The squash commit takes the description as its message, so it would not disclose the agents that assisted.",
    ...discrepancies.flatMap(([text, disclosures]) =>
      disclosures.length === 0 ? [] : [text, trailers(disclosures)]
    ),
    "End the description with these lines, after a blank line and with nothing below them, in place of the `Assisted-by` lines it ends with now:",
    trailers(expected),
    ...(trimCommand === undefined
      ? []
      : [
          "The description already has these lines, with other content below them. To have Chachamaru delete everything below that block of trailers, whatever it is, someone who can write to this repository can comment:",
          codeBlock(trimCommand, "text"),
        ]),
    "Chachamaru takes this request back once they match.",
  ].join("\n\n");
};

const describeMismatch = ({ missing, misplaced, unexpected }: Mismatch) =>
  Object.entries({ misplaced, missing, unexpected })
    .filter(([, disclosures]) => disclosures.length > 0)
    .map(([kind, disclosures]) => `${disclosures.length} ${kind}`)
    .join(", ");

const judgeDisclosures = (
  pullRequest: ReviewedPullRequest,
  reviewer: string
): ChangeRequestVerdict => {
  const verdict = evaluateAgentDisclosures(pullRequest);

  return verdict.action === "request"
    ? {
        action: "request",
        objection:
          "the Assisted-by trailers of its description differ from those of its commits",
        reason: `Assisted-by trailers: ${describeMismatch(verdict)}`,
        section: disclosuresSection(
          verdict,
          evaluateTrailerTrim(pullRequest).action === "trim"
            ? formatBotCommand("trim-after-trailers", reviewer)
            : undefined
        ),
      }
    : verdict;
};

const PRESET_URL =
  "https://github.com/publira/commitlint-config/tree/main/packages/commitlint-config#readme";

// commitlint can quote the message, so its text is kept to one line, and shown
// in a code block like the header.
const squashCommitSection = ({
  broken,
  header,
}: Extract<SquashCommitReading, { result: "rejected" }>) =>
  [
    `A squash merge takes this pull request's title and description as its commit message, which would not pass [\`${COMMITLINT_PRESET}\`](${PRESET_URL}). Its header would be:`,
    codeBlock(header, "text"),
    "commitlint reports:",
    codeBlock(
      broken
        .map(
          ({ message, name }) => `${message.replaceAll(/\s+/gu, " ")} [${name}]`
        )
        .join("\n"),
      "text"
    ),
    "Edit the title or the description so that the message passes. GitHub adds the number to the title, and it counts toward the length of the header.",
    "Chachamaru takes this request back once it does.",
  ].join("\n\n");

const judgeSquashCommit = ({
  draft,
  open,
  squashCommit,
}: ReviewedPullRequest): ChangeRequestVerdict => {
  if (!open) {
    return { action: "leave", reason: "it is not open" };
  }

  if (draft) {
    return { action: "leave", reason: "it is a draft" };
  }

  switch (squashCommit.result) {
    case "accepted": {
      return { action: "clear", reason: squashCommit.reason };
    }

    case "unknown": {
      return { action: "leave", reason: squashCommit.reason };
    }

    default: {
      return {
        action: "request",
        objection:
          "its title and description would not pass commitlint as the squash commit",
        // Only the rules' names: their messages can quote the description.
        reason: `squash commit: ${squashCommit.broken.map(({ name }) => name).join(", ")}`,
        section: squashCommitSection(squashCommit),
      };
    }
  }
};

// A reason can quote the file, so it is shown in a code block too.
const configFilesSection = (invalid: readonly InvalidConfigFile[]) =>
  [
    `This pull request leaves the files below under \`${CONFIG_DIRECTORY}\` invalid. Once it is merged, Chachamaru would skip the jobs that read them, and only its log would tell.`,
    ...invalid.flatMap(({ path, reason, schemaUrl }) => [
      `\`${path}\`, whose [JSON Schema](${schemaUrl}) an editor can check it with:`,
      codeBlock(reason, "text"),
    ]),
    "Chachamaru takes this request back once every such file that this pull request changes is valid.",
  ].join("\n\n");

const judgeConfigFiles = (
  pullRequest: ReviewedPullRequest
): ChangeRequestVerdict => {
  const verdict = evaluateConfigFiles(pullRequest);

  return verdict.action === "request"
    ? {
        action: "request",
        objection: `it leaves ${verdict.invalid.map(({ path }) => path).join(" and ")} invalid`,
        reason: verdict.invalid.map(({ reason }) => reason).join("; "),
        section: configFilesSection(verdict.invalid),
      }
    : verdict;
};

/** Evaluates every ground on which the bot requests changes. */
export const judgeChangeRequestGrounds = (
  pullRequest: ReviewedPullRequest,
  /** The App's bot login, which the review's commands mention. */
  reviewer: string
): Record<ChangeRequestGroundName, ChangeRequestVerdict> => ({
  "agent-disclosures": judgeDisclosures(pullRequest, reviewer),
  "config-files": judgeConfigFiles(pullRequest),
  "squash-commit": judgeSquashCommit(pullRequest),
});

/** Why the bot would request changes on the pull request, if it would. */
export const findChangeRequestObjection = (
  pullRequest: ReviewedPullRequest,
  reviewer: string
): string | undefined =>
  Object.values(judgeChangeRequestGrounds(pullRequest, reviewer)).find(
    (verdict) => verdict.action === "request"
  )?.objection;
