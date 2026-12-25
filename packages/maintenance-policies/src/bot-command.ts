/** What a maintainer can tell the bot to do in a comment on a pull request. */
export type BotCommand = "approve" | "status" | "trim-after-trailers";

// Four spaces or a tab make a line a code block, which shows a command
// rather than gives one.
const INDENTED_CODE = /^(?: {4}| {0,3}\t)/u;

// A line of three or more `-`, `*`, or `_`, which Markdown shows as a rule.
const THEMATIC_BREAK = /^ {0,3}(?<mark>[-*_])[ \t]*(?:\k<mark>[ \t]*){2,}$/u;

const isBlank = (line: string): boolean => line.trim() === "";

/**
 * Whether what follows a command is a footer: a blank line and then a thematic
 * break, whatever comes after it. Without the blank line, `---` makes the
 * command a heading.
 */
const isFooter = ([first = "", ...others]: readonly string[]): boolean =>
  isBlank(first) &&
  THEMATIC_BREAK.test(others.find((line) => !isBlank(line)) ?? "");

const mentionOf = (botLogin: string): string =>
  `@${botLogin.replace(/\[bot\]$/u, "")}`;

/** Writes a command as the comment that gives it. */
export const formatBotCommand = (
  command: BotCommand,
  botLogin: string
): string => `${mentionOf(botLogin)} ${command}`;

/**
 * Whether a comment gives the bot a command: the command after a mention of
 * the bot, and nothing else in the whole comment but a footer, which tools
 * append to the comments they post. A command that is quoted, shown as code, or
 * part of a longer text is only talked about, and does not count.
 */
export const isBotCommand = (
  body: string,
  command: BotCommand,
  botLogin: string
): boolean => {
  const lines = body.split(/\r?\n/u);
  const start = lines.findIndex((candidate) => !isBlank(candidate));
  const line = lines[start] ?? "";
  const rest = lines.slice(start + 1);

  const isAlone = rest.every(isBlank) || isFooter(rest);

  if (!isAlone || INDENTED_CODE.test(line)) {
    return false;
  }

  const words = line
    .trim()
    .toLowerCase()
    .split(/[ \t]+/u);

  return (
    words.length === 2 &&
    words[0] === mentionOf(botLogin).toLowerCase() &&
    words[1] === command
  );
};
