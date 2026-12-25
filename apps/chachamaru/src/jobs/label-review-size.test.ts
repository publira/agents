import { createGitHubClient } from "@publira/github";
import { describe, expect, it, vi } from "vitest";

import {
  labelReviewSize,
  summarizeLabelReviewSizeResult,
} from "./label-review-size.ts";

const REPOSITORY = "/repos/publira/publira";
const PULL = `${REPOSITORY}/pulls/70`;
const READ_CONFIG = `GET ${REPOSITORY}/contents/.chachamaru%2Freview-size.yml`;
const LABELS = `${REPOSITORY}/issues/70/labels`;

interface File {
  filename: string;
  additions: number;
  deletions: number;
  patch?: string;
}

const SOURCE: File = {
  additions: 2,
  deletions: 1,
  filename: "server/auth/session.go",
  patch: "@@ -1,2 +1,3 @@\n-const ttl = 1\n+const ttl = 2\n+}",
};

const CONFIG = "weights: [{ coefficient: 0.5, paths: [e2e/**] }]";

interface Scenario {
  /** The repository's declaration, or `null` when it has none. */
  config?: string | null;
  /** Its draft state and labels at each read; the last one stays. */
  reads?: readonly { draft?: boolean; labels?: readonly string[] }[];
  state?: string;
  files?: readonly File[];
  changedFiles?: number;
  /** The repository's label, or `null` when it has none. */
  label?: { archived_at: string | null } | null;
}

const fileResponse = (content: string) =>
  Response.json({
    content: Buffer.from(content).toString("base64"),
    encoding: "base64",
    type: "file",
  });

// Answers the GitHub API for publira/publira#70 and records the requests.
const fakeGitHub = ({
  reads = [{}],
  state = "open",
  files = [SOURCE],
  changedFiles = files.length,
  label = { archived_at: null },
  config = CONFIG,
}: Scenario = {}) => {
  const routes: string[] = [];
  const writes: unknown[] = [];
  const pending = [...reads];

  const fetchImpl = vi.fn<typeof fetch>((input, init) => {
    const url = new URL(String(input));
    const route = `${init?.method ?? "GET"} ${url.pathname}`;
    routes.push(route);

    const respond = () => {
      if (route === `GET ${PULL}`) {
        const read = pending.length > 1 ? pending.shift() : pending[0];

        return Response.json({
          changed_files: changedFiles,
          draft: read?.draft ?? false,
          labels: (read?.labels ?? []).map((name) => ({ name })),
          state,
        });
      }

      if (route === `GET ${PULL}/files`) {
        return Response.json(files);
      }

      if (route === `GET ${REPOSITORY}/contents/.gitattributes`) {
        return fileResponse("**/gen/** linguist-generated");
      }

      if (route === READ_CONFIG && config !== null) {
        return fileResponse(config);
      }

      if (route.startsWith(`GET ${REPOSITORY}/labels/`) && label !== null) {
        return Response.json(label);
      }

      if (route === `POST ${LABELS}`) {
        writes.push(JSON.parse(String(init?.body)));

        return Response.json([]);
      }

      return Response.json({ message: "Not Found" }, { status: 404 });
    };

    const response = respond();
    Object.defineProperty(response, "url", { value: url.href });

    return Promise.resolve(response);
  });

  return {
    octokit: createGitHubClient({ fetch: fetchImpl }),
    routes,
    writes,
  };
};

const location = {
  authorLabelDelay: 0,
  owner: "publira",
  pullNumber: 70,
  repo: "publira",
};

describe(labelReviewSize, () => {
  it("adds the label of the score", async () => {
    const { octokit, writes } = fakeGitHub({
      files: [
        SOURCE,
        {
          additions: 5000,
          deletions: 0,
          filename: "server/gen/models.go",
        },
      ],
    });

    await expect(
      labelReviewSize({ ...location, octokit })
    ).resolves.toStrictEqual({ label: "size/xs", score: 2, status: "added" });
    expect(writes).toStrictEqual([{ labels: ["size/xs"] }]);
  });

  it("counts every line of a file whose patch GitHub leaves out", async () => {
    const { octokit } = fakeGitHub({
      files: [{ additions: 250, deletions: 50, filename: "server/large.go" }],
    });

    await expect(
      labelReviewSize({ ...location, octokit })
    ).resolves.toStrictEqual({ label: "size/m", score: 300, status: "added" });
  });

  it("writes nothing in a dry run", async () => {
    const { octokit, writes } = fakeGitHub();

    await expect(
      labelReviewSize({ ...location, dryRun: true, octokit })
    ).resolves.toStrictEqual({
      label: "size/xs",
      score: 2,
      status: "would-add",
    });
    expect(writes).toStrictEqual([]);
  });

  it.each<[string, Scenario, string]>([
    ["a draft", { reads: [{ draft: true }] }, "it is a draft"],
    ["a closed one", { state: "closed" }, "it is not open"],
    [
      "one its author labelled",
      { reads: [{ labels: ["size/l"] }] },
      "it is already labelled size/l",
    ],
    [
      "one with more files than GitHub lists",
      { changedFiles: 3001 },
      "GitHub lists only 1 of its 3001 changed files",
    ],
  ])("leaves %s alone", async (_, scenario, reason) => {
    const { octokit, writes } = fakeGitHub(scenario);

    await expect(
      labelReviewSize({ ...location, octokit })
    ).resolves.toStrictEqual({ reason, status: "left" });
    expect(writes).toStrictEqual([]);
  });

  it.each<[string, Scenario, string]>([
    [
      "the author labels it after opening it",
      { reads: [{}, { labels: ["size/m"] }] },
      "it is already labelled size/m",
    ],
    [
      "the repository does not define the label",
      { label: null },
      "the repository does not define the size/xs label",
    ],
    [
      "the repository archived the label",
      { label: { archived_at: "2026-12-01T00:00:00Z" } },
      "the repository archived the size/xs label",
    ],
  ])("adds nothing when %s", async (_, scenario, reason) => {
    const { octokit, writes } = fakeGitHub(scenario);

    await expect(
      labelReviewSize({ ...location, octokit })
    ).resolves.toStrictEqual({
      reason,
      label: "size/xs",
      score: 2,
      status: "left",
    });
    expect(writes).toStrictEqual([]);
  });

  it.each<[string, Scenario, string]>([
    ["a draft", { reads: [{ draft: true }] }, "it is a draft"],
    [
      "one its author labelled",
      { reads: [{ labels: ["size/l"] }] },
      "it is already labelled size/l",
    ],
  ])("scores %s when asked to", async (_, scenario, reason) => {
    const { octokit, writes } = fakeGitHub(scenario);

    await expect(
      labelReviewSize({ ...location, octokit, scoreAlways: true })
    ).resolves.toStrictEqual({
      reason,
      label: "size/xs",
      score: 2,
      status: "left",
    });
    expect(writes).toStrictEqual([]);
  });

  it("weighs a file as the repository declares", async () => {
    const { octokit } = fakeGitHub({
      files: [{ ...SOURCE, filename: "e2e/reader.ts" }],
    });

    await expect(
      labelReviewSize({ ...location, octokit })
    ).resolves.toMatchObject({ score: 1, status: "added" });
  });

  it.each<[string, string | null, string]>([
    [
      "without a declaration",
      null,
      "the default branch has no .chachamaru/review-size.yml",
    ],
    [
      "with an invalid one",
      "weights: [{ coefficient: -1, paths: [e2e/**] }]",
      ".chachamaru/review-size.yml: ",
    ],
  ])(
    "asks GitHub nothing else about a repository %s",
    async (_, config, reason) => {
      const { octokit, routes } = fakeGitHub({ config });

      await expect(
        labelReviewSize({ ...location, octokit })
      ).resolves.toStrictEqual({
        reason: expect.stringContaining(reason),
        status: "left",
      });
      expect(routes).toStrictEqual([READ_CONFIG]);
    }
  );
});

describe(summarizeLabelReviewSizeResult, () => {
  it("logs the score and the label", () => {
    expect(
      summarizeLabelReviewSizeResult({
        label: "size/s",
        score: 80,
        status: "added",
      })
    ).toStrictEqual({
      label: "size/s",
      modelInvoked: false,
      reason: undefined,
      score: 80,
      status: "added",
    });
  });
});
