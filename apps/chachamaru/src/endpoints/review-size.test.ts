import { createGitHubClient } from "@publira/github";
import type { Octokit, RepositoryName } from "@publira/github";
import { describe, expect, it, vi } from "vitest";

import type { Log } from "#runtime/log.ts";

import {
  createReviewSizeEndpoint,
  MAX_REVIEW_SIZE_DIFF_BYTES,
  REVIEW_SIZE_CACHE_LIMIT,
} from "./review-size.ts";

const CONFIG_FILE = "/contents/.chachamaru%2Freview-size.yml";
const CONFIG = `/repos/publira/publira${CONFIG_FILE}`;
const GITATTRIBUTES = "/repos/publira/publira/contents/.gitattributes";

const setup = ({
  config = "weights: [{ coefficient: 0.5, paths: [e2e/**] }]",
  gitattributes = "**/gen/** linguist-generated",
}: { config?: string; gitattributes?: string | null } = {}) => {
  const paths: string[] = [];
  const clock = { now: 0 };

  // The status that GitHub refuses the requests for a path with.
  const refusals = new Map<string, number>();

  // Only publira/publira has the files.
  const files = new Map([
    [CONFIG, config],
    ...(gitattributes === null
      ? []
      : [[GITATTRIBUTES, gitattributes] as const]),
  ]);

  const octokit = createGitHubClient({
    fetch: vi.fn<typeof fetch>((input) => {
      const { pathname } = new URL(String(input));
      paths.push(pathname);
      const content = files.get(pathname.toLowerCase().replace("%2f", "%2F"));
      const refusal = refusals.get(pathname);

      if (refusal !== undefined || content === undefined) {
        return Promise.resolve(
          Response.json({ message: "Refused" }, { status: refusal ?? 404 })
        );
      }

      return Promise.resolve(
        Response.json({
          content: Buffer.from(content).toString("base64"),
          encoding: "base64",
          type: "file",
        })
      );
    }),
  });

  const log = vi.fn<Log>();

  // The App finds no installation for a repository elsewhere.
  const getOctokit = vi.fn<(repository: RepositoryName) => Promise<Octokit>>(
    ({ owner }) =>
      owner === "elsewhere"
        ? Promise.reject(Object.assign(new Error("Not Found"), { status: 404 }))
        : Promise.resolve(octokit)
  );

  const endpoint = createReviewSizeEndpoint({
    getOctokit,
    log,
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

  return { clock, endpoint, getOctokit, log, paths, post, refusals };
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
    expect(paths).toStrictEqual([CONFIG, GITATTRIBUTES]);
  });

  it("weighs a file as the repository declares", async () => {
    const { post } = setup();
    const response = await post(diffOf("e2e/reader.ts", "+one", "+two"));

    await expect(response.json()).resolves.toMatchObject({ score: 1 });
  });

  it("scores for a repository without .gitattributes", async () => {
    const { post } = setup({ gitattributes: null });
    const response = await post(DIFF);

    await expect(response.json()).resolves.toMatchObject({ score: 2 });
  });

  it("reads the files again after a minute", async () => {
    const { clock, paths, post } = setup();

    await post(DIFF);
    clock.now = 59_999;
    await post(DIFF, "Publira/Publira");

    expect(paths).toHaveLength(2);

    clock.now = 60_000;
    await post(DIFF);

    expect(paths).toHaveLength(4);
  });

  it("does not keep a failure to read .gitattributes", async () => {
    const { log, post, refusals } = setup();
    refusals.set(GITATTRIBUTES, 403);

    const failed = await post(DIFF);

    expect(failed.status).toBe(502);
    expect(log).toHaveBeenCalledWith(
      "error",
      "Review size failed: .gitattributes cannot be read",
      expect.objectContaining({ repository: "publira/publira", status: 403 })
    );

    refusals.clear();

    const { status } = await post(DIFF);

    expect(status).toBe(200);
  });

  it("does not keep a failure to read the weights, or log for which repository", async () => {
    const { log, post, refusals } = setup();
    refusals.set(CONFIG, 403);

    const failed = await post(DIFF);

    expect(failed.status).toBe(502);
    expect(log.mock.calls).toStrictEqual([
      [
        "error",
        "Review size failed: the weights cannot be read",
        {
          bytes: Buffer.byteLength(DIFF),
          endpoint: "review-size",
          error: "Refused",
          status: 403,
        },
      ],
    ]);

    refusals.clear();

    const { status } = await post(DIFF);

    expect(status).toBe(200);
  });

  it("fails when the App cannot look up the repository", async () => {
    const { getOctokit, post } = setup();
    getOctokit.mockRejectedValueOnce(
      Object.assign(new Error("Bad credentials"), { status: 401 })
    );

    const { status } = await post(DIFF);

    expect(status).toBe(502);
  });

  it("does not tell a repository without weights from one it cannot reach", async () => {
    const { getOctokit, log, paths, post } = setup();

    const undeclared = await post(DIFF, "publira/ops");
    const unreachable = await post(DIFF, "elsewhere/ops");

    expect([undeclared.status, unreachable.status]).toStrictEqual([404, 404]);
    await expect(unreachable.json()).resolves.toStrictEqual(
      await undeclared.json()
    );

    // Asked again within the minute, it answers from what it kept.
    await post(DIFF, "publira/OPS");
    await post(DIFF, "elsewhere/ops");

    expect(getOctokit).toHaveBeenCalledTimes(2);
    expect(paths).toStrictEqual([`/repos/publira/ops${CONFIG_FILE}`]);
    expect(log).not.toHaveBeenCalled();
  });

  it("keeps a limited number of repositories", async () => {
    const { getOctokit, post } = setup();

    await post("", "elsewhere/first");

    for (let index = 0; index < REVIEW_SIZE_CACHE_LIMIT; index += 1) {
      // oxlint-disable-next-line no-await-in-loop -- in the order they are kept
      await post("", `elsewhere/${index}`);
    }

    getOctokit.mockClear();
    await post("", `elsewhere/${REVIEW_SIZE_CACHE_LIMIT - 1}`);

    expect(getOctokit).not.toHaveBeenCalled();

    await post("", "elsewhere/first");

    expect(getOctokit).toHaveBeenCalledOnce();
  });

  it("scores nothing with invalid weights, and keeps the reason in the log", async () => {
    const { log, paths, post } = setup({
      config: "weights: [{ coefficient: -1, paths: [e2e/**] }]",
    });

    const response = await post(DIFF);

    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toStrictEqual({
      error:
        "The repository's .chachamaru/review-size.yml is invalid, so nothing is scored.",
    });
    expect(paths).toStrictEqual([CONFIG]);
    expect(log.mock.calls).toStrictEqual([
      [
        "warn",
        "Review size refused: the weights are invalid",
        {
          bytes: Buffer.byteLength(DIFF),
          endpoint: "review-size",
          error: expect.stringContaining("weights[0].coefficient"),
          repository: "publira/publira",
        },
      ],
    ]);
  });

  it("refuses a request without a valid name before it asks GitHub", async () => {
    const { endpoint, getOctokit, log, post } = setup();

    const malformed = await post(DIFF, "publira");
    const traversing = await post(DIFF, "../app");

    const missing = await endpoint(
      new Request("https://chachamaru.publira.dev/review-size", {
        body: DIFF,
        method: "POST",
      })
    );

    expect([malformed.status, traversing.status, missing.status]).toStrictEqual(
      [400, 400, 400]
    );
    expect(getOctokit).not.toHaveBeenCalled();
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
        },
      ],
    ]);

    const failing = setup();
    failing.refusals.set(GITATTRIBUTES, 403);
    await failing.post(DIFF);
    failing.refusals.set(CONFIG, 403);
    failing.clock.now = 60_000;
    await failing.post(DIFF);

    const invalid = setup({ config: "weights: 1" });
    await invalid.post(DIFF);

    expect(failing.log).toHaveBeenCalledTimes(2);
    expect(invalid.log).toHaveBeenCalledOnce();
    expect(
      JSON.stringify([
        ...log.mock.calls,
        ...failing.log.mock.calls,
        ...invalid.log.mock.calls,
      ])
    ).not.toContain("secret");
  });
});
