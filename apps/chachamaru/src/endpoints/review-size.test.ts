import { createGitHubClient } from "@publira/github";
import { describe, expect, it, vi } from "vitest";

import type { Log } from "#runtime/log.ts";

import {
  createReviewSizeEndpoint,
  MAX_REVIEW_SIZE_DIFF_BYTES,
} from "./review-size.ts";

const CONTENTS = "/repos/publira/publira/contents/.gitattributes";

const setup = ({
  gitattributes = "**/gen/** linguist-generated",
}: { gitattributes?: string | null } = {}) => {
  const paths: string[] = [];
  const clock = { now: 0 };
  const github = { status: 200 };

  const octokit = createGitHubClient({
    fetch: vi.fn<typeof fetch>((input) => {
      const { pathname } = new URL(String(input));
      paths.push(pathname);

      if (github.status !== 200) {
        return Promise.resolve(
          Response.json({ message: "Refused" }, { status: github.status })
        );
      }

      return Promise.resolve(
        gitattributes === null
          ? Response.json({ message: "Not Found" }, { status: 404 })
          : Response.json({
              content: Buffer.from(gitattributes).toString("base64"),
              encoding: "base64",
              type: "file",
            })
      );
    }),
  });

  const log = vi.fn<Log>();

  const endpoint = createReviewSizeEndpoint({
    log,
    getOctokit: () => octokit,
    now: () => clock.now,
  });

  const post = (
    body: ReadableStream | string,
    repository = "publira/publira"
  ) =>
    endpoint(
      new Request(
        `https://chachamaru.publira.dev/review-size?repository=${repository}`,
        { body, duplex: "half", method: "POST" }
      )
    );

  return { clock, endpoint, github, log, paths, post };
};

const diffOf = (file: string, ...changes: string[]) =>
  [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    "@@ -1 +1 @@",
    ...changes,
    "",
  ].join("\n");

const DIFF =
  diffOf("server/secret-feature.go", "+secretToken := 1", "+}") +
  diffOf("server/gen/secret.go", "+secretToken := 2");

describe(createReviewSizeEndpoint, () => {
  it("answers the score, the label, and what each file adds", async () => {
    const { paths, post } = setup();
    const response = await post(DIFF);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({
      files: [
        {
          coefficient: 1,
          file: "server/secret-feature.go",
          score: 1,
          significantLines: 1,
        },
        {
          coefficient: 0,
          file: "server/gen/secret.go",
          score: 0,
          significantLines: 1,
        },
      ],
      label: "size/xs",
      score: 1,
    });
    expect(paths).toStrictEqual([CONTENTS]);
  });

  it("scores for a repository without .gitattributes", async () => {
    const { post } = setup({ gitattributes: null });
    const response = await post(DIFF);

    await expect(response.json()).resolves.toMatchObject({ score: 2 });
  });

  it("reads .gitattributes again after a minute", async () => {
    const { clock, paths, post } = setup();

    await post(DIFF);
    clock.now = 59_999;
    await post(DIFF, "Publira/Publira");

    expect(paths).toHaveLength(1);

    clock.now = 60_000;
    await post(DIFF);

    expect(paths).toHaveLength(2);
  });

  it("does not keep a failure to read .gitattributes", async () => {
    const { github, log, post } = setup();
    github.status = 403;

    const failed = await post(DIFF);

    expect(failed.status).toBe(502);
    expect(log).toHaveBeenCalledWith(
      "error",
      "Review size failed: .gitattributes cannot be read",
      expect.objectContaining({ repository: "publira/publira", status: 403 })
    );

    github.status = 200;

    const { status } = await post(DIFF);

    expect(status).toBe(200);
  });

  it("refuses a repository without weights, and one it cannot read", async () => {
    const { endpoint, log, paths, post } = setup();

    const unknown = await post(DIFF, "publira/ops");
    const malformed = await post(DIFF, "publira");

    const missing = await endpoint(
      new Request("https://chachamaru.publira.dev/review-size", {
        body: DIFF,
        method: "POST",
      })
    );

    expect([unknown.status, malformed.status, missing.status]).toStrictEqual([
      404, 400, 400,
    ]);
    expect(paths).toStrictEqual([]);
    expect(log).not.toHaveBeenCalled();
  });

  it("refuses a body over the limit without reading the rest", async () => {
    const { paths, post } = setup();
    const chunk = new Uint8Array(MAX_REVIEW_SIZE_DIFF_BYTES / 4);
    let pulls = 0;

    const response = await post(
      new ReadableStream({
        pull(controller) {
          pulls += 1;
          controller.enqueue(chunk);
        },
      })
    );

    expect(response.status).toBe(413);
    expect(pulls).toBeLessThan(8);
    expect(paths).toStrictEqual([]);
  });

  it("refuses a body that is no diff", async () => {
    const { paths, post } = setup();
    const response = await post("secretToken");

    expect(response.status).toBe(400);
    expect(paths).toStrictEqual([]);
  });

  it("logs the repository, the size, and the score, but nothing of the body", async () => {
    const { log, post } = setup();

    await post(DIFF);
    await post(`${DIFF}\n`.replaceAll("diff --git", "secret"));

    expect(log.mock.calls).toStrictEqual([
      [
        "info",
        "Review size scored",
        {
          bytes: Buffer.byteLength(DIFF),
          endpoint: "review-size",
          label: "size/xs",
          repository: "publira/publira",
          score: 1,
        },
      ],
      [
        "info",
        "Review size refused: the body is no diff",
        {
          bytes: expect.any(Number),
          endpoint: "review-size",
          repository: "publira/publira",
        },
      ],
    ]);

    const failing = setup();
    failing.github.status = 403;
    await failing.post(DIFF);

    expect(
      JSON.stringify([...log.mock.calls, ...failing.log.mock.calls])
    ).not.toContain("secret");
  });
});
