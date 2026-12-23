// Four spaces or a tab make a line a code block, which shows a command
// rather than gives one.
const INDENTED_CODE = /^(?: {4}| {0,3}\t)/u;

/**
 * Whether a comment tells the bot to approve the pull request: `approve`
 * after a mention of the bot, and nothing else in the whole comment. A
 * command that is quoted, shown as code, or part of a longer text is only
 * talked about, and does not count.
 */
export const isApprovalCommand = (body: string, botLogin: string): boolean => {
  const slug = botLogin.replace(/\[bot\]$/u, "").toLowerCase();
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
    words.length === 2 && words[0] === `@${slug}` && words[1] === "approve"
  );
};
