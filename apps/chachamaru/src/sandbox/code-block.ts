/**
 * A Markdown code block of text that may hold backticks itself: its fence is
 * longer than any run of backticks in the text.
 */
export const codeBlock = (text: string, language = ""): string => {
  const longest = Math.max(
    0,
    ...Array.from(text.matchAll(/`+/gu), ([run]) => run.length)
  );

  const fence = "`".repeat(Math.max(3, longest + 1));

  const body = text.endsWith("\n") ? text : `${text}\n`;

  return `${fence}${language}\n${body}${fence}`;
};

/**
 * A Markdown code span of text on one line, which may hold backticks itself.
 * It keeps a name that others chose from being read as markup or a mention.
 */
export const codeSpan = (text: string): string => {
  const line = text.replaceAll(/\s+/gu, " ").trim();

  const longest = Math.max(
    0,
    ...Array.from(line.matchAll(/`+/gu), ([run]) => run.length)
  );

  const fence = "`".repeat(longest + 1);
  // GitHub takes one space off each end, which keeps the fences apart.
  const space = longest === 0 ? "" : " ";

  return `${fence}${space}${line}${space}${fence}`;
};
