/** What a maintainer can tell the bot to do in a comment on a pull request. */
export type BotCommand = "approve" | "trim-after-trailers";

// Four spaces or a tab make a line a code block, which shows a command
// rather than gives one.
const INDENTED_CODE = /^(?: {4}| {0,3}\t)/u;

const mentionOf = (botLogin: string): string =>
  `@${botLogin.replace(/\[bot\]$/u, "")}`;

/** Writes a command as the comment that gives it. */
export const formatBotCommand = (
  command: BotCommand,
  botLogin: string
): string => `${mentionOf(botLogin)} ${command}`;

/**
 * Whether a comment gives the bot a command: the command after a mention of
 * the bot, and nothing else in the whole comment. A command that is quoted,
 * shown as code, or part of a longer text is only talked about, and does not
 * count.
 */
export const isBotCommand = (
  body: string,
  command: BotCommand,
  botLogin: string
): boolean => {
  const lines = body.split(/\r?\n/u).filter((line) => line.trim() !== "");
  const [line = ""] = lines;

  if (lines.length !== 1 || INDENTED_CODE.test(line)) {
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
