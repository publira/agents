import { readFile } from "node:fs/promises";

import {
  BRANCH_CLEANUP_CONFIG_SCHEMA_URL,
  REGENERATION_CONFIG_SCHEMA_URL,
  REVIEW_SIZE_CONFIG_SCHEMA_URL,
} from "@publira/maintenance-policies";
import { describe, expect, it } from "vitest";

import { respondWithHomePage } from "./home.ts";

const HOME_URL = "https://chachamaru.publira.dev/";

const README_URL =
  "https://github.com/publira/agents/blob/main/apps/chachamaru/README.md";

const get = () => respondWithHomePage(new Request(HOME_URL));

const readLinks = async (): Promise<string[]> => {
  const page = await get().text();

  return [...page.matchAll(/<a href="(?<url>[^"]*)"/gu)].map(
    ({ groups }) => groups?.url ?? ""
  );
};

/** The anchors that GitHub gives the headings of the README. */
const readReadmeAnchors = async (): Promise<string[]> => {
  const readme = await readFile(
    new URL("../../README.md", import.meta.url),
    "utf-8"
  );

  return [...readme.matchAll(/^#{2,6} (?<heading>.+)$/gmu)].map(
    ({ groups }) =>
      groups?.heading
        ?.toLowerCase()
        .replaceAll(/[^\p{Letter}\p{Number} _-]/gu, "")
        .replaceAll(" ", "-") ?? ""
  );
};

describe(respondWithHomePage, () => {
  it("answers GET with the bot's page", async () => {
    const response = get();
    const page = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(
      "text/html; charset=utf-8"
    );
    expect(page).toContain("<title>Chachamaru, Publira's maintenance bot");
    expect(page).toContain(`<link rel="canonical" href="${HOME_URL}">`);
  });

  it("answers HEAD with the headers of GET and no body", async () => {
    const response = respondWithHomePage(
      new Request(HOME_URL, { method: "HEAD" })
    );

    expect(response.status).toBe(200);
    expect([...response.headers]).toStrictEqual([...get().headers]);
    await expect(response.text()).resolves.toBe("");
  });

  it("links only to sections that the README has", async () => {
    const anchors = await readReadmeAnchors();

    const links = await readLinks();

    const linked = links
      .filter((url) => url.startsWith(`${README_URL}#`))
      .map((url) => url.slice(README_URL.length + 1));

    expect(linked).not.toHaveLength(0);
    expect(linked.filter((anchor) => !anchors.includes(anchor))).toStrictEqual(
      []
    );
  });

  it("links the schemas that the bot serves", async () => {
    const links = await readLinks();

    expect(links).toContain(`${README_URL}#inactive-branch-cleanup`);
    expect(links).toContain(BRANCH_CLEANUP_CONFIG_SCHEMA_URL);
    expect(links).toContain(REGENERATION_CONFIG_SCHEMA_URL);
    expect(links).toContain(REVIEW_SIZE_CONFIG_SCHEMA_URL);
  });

  it("runs no script and loads nothing", async () => {
    const response = get();
    const page = await response.text();

    expect(response.headers.get("content-security-policy")).toContain(
      "default-src 'none'"
    );
    expect(page).not.toMatch(/<script|\ssrc=|@import|url\(/u);
  });
});
