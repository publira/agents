import {
  areSameDisclosures,
  disclosuresIn,
  evaluateAgentDisclosures,
  isTrailerBlock,
  withoutCode,
} from "./agent-disclosure.ts";
import type { AgentDisclosureInput } from "./agent-disclosure.ts";

const LINE_BREAK = /\r\n?|\n/gu;
const INLINE_CODE = /`[^`\n]*`/gu;

// A line that is a bare URL reads as a trailer with its scheme as the key.
const BARE_URL = /^[a-z][a-z0-9+.-]*:\/\//iu;

// The HTML elements that hold whole paragraphs, such as an example.
const HTML_CONTAINER =
  /<(?<close>\/?)(?:blockquote|details|div|pre|table)(?=[\s>])/giu;

export type TrailerTrimVerdict =
  | { action: "leave"; reason: string }
  /** `body` is what remains: a prefix of the pull request's body. */
  | { action: "trim"; body: string };

const leave = (reason: string): TrailerTrimVerdict => ({
  action: "leave",
  reason,
});

interface Paragraph {
  /** The index of its first line, and of the one after its last. */
  start: number;
  end: number;
}

const paragraphsOf = (lines: readonly string[]): Paragraph[] => {
  const blanks = lines.flatMap((line, index) =>
    line.trim() === "" ? [index] : []
  );

  return [...blanks, lines.length].flatMap((end, index) => {
    const start = (blanks[index - 1] ?? -1) + 1;

    return start < end ? [{ end, start }] : [];
  });
};

/** Whether a Markdown text ends inside an HTML comment or element. */
const endsInHtml = (lines: readonly string[]): boolean => {
  const parts = lines.join("\n").replaceAll(INLINE_CODE, "").split("-->");

  if (parts.at(-1)?.includes("<!--") === true) {
    return true;
  }

  const visible = parts.map((part) => part.split("<!--", 1)[0]).join("");
  let depth = 0;

  for (const { groups } of visible.matchAll(HTML_CONTAINER)) {
    depth += groups?.close === "/" ? -1 : 1;
  }

  return depth > 0;
};

/**
 * Decides whether a pull request's body can be cut after its block of trailers
 * so that it passes the check of `evaluateAgentDisclosures`, which it fails
 * because of what follows the block. The block is the only one that discloses
 * exactly the agents and models of the commits. What follows it is not looked
 * at to recognize it: any text goes, but not a disclosure, nor what consists
 * of trailers only. When it is not certain which block is meant, nothing is
 * cut.
 */
export const evaluateTrailerTrim = (
  input: AgentDisclosureInput
): TrailerTrimVerdict => {
  const check = evaluateAgentDisclosures(input);

  if (check.action !== "request") {
    return leave(check.reason);
  }

  const lines = withoutCode(input.body);
  const paragraphs = paragraphsOf(lines);

  const [block, ...others] = paragraphs.filter(({ start, end }) => {
    const paragraph = lines.slice(start, end);

    return (
      isTrailerBlock(paragraph) &&
      areSameDisclosures(disclosuresIn(paragraph), check.expected)
    );
  });

  if (block === undefined) {
    return leave(
      "no block of trailers in the description has the disclosures of its commits"
    );
  }

  if (others.length > 0) {
    return leave(
      "several blocks of trailers in the description have the disclosures of its commits"
    );
  }

  if (endsInHtml(lines.slice(0, block.start))) {
    return leave("the block of trailers is inside an HTML comment or element");
  }

  if (disclosuresIn(lines.slice(block.end)).length > 0) {
    return leave(
      "the description discloses agents below the block of trailers"
    );
  }

  const isOnlyTrailers = paragraphs
    .filter(({ start }) => start >= block.end)
    .every(({ start, end }) => {
      const paragraph = lines.slice(start, end);

      return (
        isTrailerBlock(paragraph) &&
        !paragraph.some((line) => BARE_URL.test(line))
      );
    });

  if (isOnlyTrailers) {
    return leave("only other trailers follow the block of trailers");
  }

  // The lines above are the body's own, one for one.
  const lineBreaks = [...input.body.matchAll(LINE_BREAK)];
  const body = input.body.slice(0, lineBreaks[block.end - 1]?.index);

  return evaluateAgentDisclosures({ ...input, body }).action === "clear"
    ? { action: "trim", body }
    : leave("the description would not pass the check without what follows");
};
