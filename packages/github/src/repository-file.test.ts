import { describe, expect, it, vi } from "vitest";

import { createGitHubClient } from "./client.ts";
import {
  readBoundedRepositoryFile,
  readOptionalRepositoryFile,
  readRepositoryFile,
} from "./repository-file.ts";

const location = {
  owner: "publira",
  path: "pnpm-workspace.yaml",
  ref: "main",
  repo: "agents",
};

const respondWith = (response: Response) =>
  vi.fn<typeof fetch>(() => Promise.resolve(response));

const fileResponse = (content: string): Response =>
  Response.json({
    content: Buffer.from(content).toString("base64"),
    encoding: "base64",
    name: "pnpm-workspace.yaml",
    path: "pnpm-workspace.yaml",
    type: "file",
  });

describe(readRepositoryFile, () => {
  it("decodes the file contents", async () => {
    const fetchImpl = respondWith(fileResponse("packages:\n  - apps/*\n"));

    const content = await readRepositoryFile(
      createGitHubClient({ fetch: fetchImpl }),
      location
    );

    expect(content).toBe("packages:\n  - apps/*\n");
    expect(String(fetchImpl.mock.calls[0]?.[0])).toBe(
      "https://api.github.com/repos/publira/agents/contents/pnpm-workspace.yaml?ref=main"
    );
  });

  it("sends the token", async () => {
    const fetchImpl = respondWith(fileResponse(""));

    await readRepositoryFile(
      createGitHubClient({ auth: "test-token", fetch: fetchImpl }),
      location
    );

    const headers = new Headers(fetchImpl.mock.calls[0]?.[1]?.headers);

    expect(headers.get("authorization")).toBe("token test-token");
  });

  it("rejects a directory", async () => {
    const fetchImpl = respondWith(Response.json([]));

    await expect(
      readRepositoryFile(createGitHubClient({ fetch: fetchImpl }), location)
    ).rejects.toThrow("publira/agents/pnpm-workspace.yaml is not a file");
  });

  it("reads a file over 1 MB as raw content", async () => {
    const content = "lockfileVersion: '9.0'\n";

    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({
          content: "",
          encoding: "none",
          name: "pnpm-lock.yaml",
          path: "pnpm-lock.yaml",
          type: "file",
        })
      )
      .mockResolvedValueOnce(
        new Response(content, {
          headers: {
            "content-type": "application/vnd.github.v3.raw; charset=utf-8",
          },
        })
      );

    await expect(
      readRepositoryFile(createGitHubClient({ fetch: fetchImpl }), location)
    ).resolves.toBe(content);

    const headers = new Headers(fetchImpl.mock.calls[1]?.[1]?.headers);

    expect(headers.get("accept")).toBe("application/vnd.github.v3.raw");
    expect(String(fetchImpl.mock.calls[1]?.[0])).toBe(
      "https://api.github.com/repos/publira/agents/contents/pnpm-workspace.yaml?ref=main"
    );
  });
});

describe(readOptionalRepositoryFile, () => {
  it("decodes the file contents", async () => {
    const fetchImpl = respondWith(fileResponse("packages: []\n"));

    await expect(
      readOptionalRepositoryFile(
        createGitHubClient({ fetch: fetchImpl }),
        location
      )
    ).resolves.toBe("packages: []\n");
  });

  it("returns undefined for a missing file", async () => {
    const fetchImpl = respondWith(
      Response.json({ message: "Not Found" }, { status: 404 })
    );

    await expect(
      readOptionalRepositoryFile(
        createGitHubClient({ fetch: fetchImpl }),
        location
      )
    ).resolves.toBeUndefined();
  });

  it("passes on other failures", async () => {
    const fetchImpl = respondWith(
      Response.json({ message: "Forbidden" }, { status: 403 })
    );

    await expect(
      readOptionalRepositoryFile(
        createGitHubClient({ fetch: fetchImpl }),
        location
      )
    ).rejects.toMatchObject({ status: 403 });
  });
});

const fileOfSize = (size: number) => ({
  content: Buffer.from("weights: []").toString("base64"),
  encoding: "base64",
  type: "file",
  size,
});

describe(readBoundedRepositoryFile, () => {
  it.each([
    [
      "a file at the limit",
      Response.json(fileOfSize(11)),
      { result: "file", source: "weights: []" },
    ],
    [
      "a file over the limit",
      Response.json(fileOfSize(12)),
      { result: "too-large", size: 12 },
    ],
    ["a directory", Response.json([]), { result: "not-a-file" }],
    [
      "a broken symlink",
      Response.json({ size: 3, target: "x", type: "symlink" }),
      { result: "not-a-file" },
    ],
    [
      "a missing file",
      Response.json({ message: "Not Found" }, { status: 404 }),
      { result: "missing" },
    ],
  ])("reads %s", async (_label, response, reading) => {
    await expect(
      readBoundedRepositoryFile(
        createGitHubClient({ fetch: respondWith(response) }),
        { ...location, maxBytes: 11 }
      )
    ).resolves.toStrictEqual(reading);
  });

  it("passes on other failures", async () => {
    const response = Response.json({ message: "Forbidden" }, { status: 403 });

    await expect(
      readBoundedRepositoryFile(
        createGitHubClient({ fetch: respondWith(response) }),
        { ...location, maxBytes: 11 }
      )
    ).rejects.toMatchObject({ status: 403 });
  });
});
