import type { Octokit } from "@octokit/rest";
import { z } from "zod";

import { requestFailure } from "./request-error.ts";

export interface RepositoryFileLocation {
  owner: string;
  repo: string;
  path: string;
  /** A branch, tag, or commit. Defaults to the default branch. */
  ref?: string;
}

/** Reads a text file from a repository. */
export const readRepositoryFile = async (
  octokit: Octokit,
  { owner, repo, path, ref }: RepositoryFileLocation
): Promise<string> => {
  const { data } = await octokit.rest.repos.getContent({
    owner,
    path,
    ref,
    repo,
  });

  const location = `${owner}/${repo}/${path}`;

  if (Array.isArray(data) || data.type !== "file") {
    throw new Error(`${location} is not a file`);
  }

  if (data.encoding === "base64") {
    return Buffer.from(data.content, "base64").toString("utf-8");
  }

  // The contents API leaves `content` empty for a file over 1 MB, and the
  // raw media type returns it whole, up to 100 MB.
  const raw = await octokit.rest.repos.getContent({
    mediaType: { format: "raw" },
    owner,
    path,
    ref,
    repo,
  });

  return z
    .string({ error: `${location} did not come back as text` })
    .parse(raw.data);
};

/**
 * Reads a text file from a repository, or returns `undefined` when the
 * repository has no file at that path.
 */
export const readOptionalRepositoryFile = async (
  octokit: Octokit,
  location: RepositoryFileLocation
): Promise<string | undefined> => {
  try {
    return await readRepositoryFile(octokit, location);
  } catch (error) {
    if (requestFailure.safeParse(error).data?.status === 404) {
      return undefined;
    }

    throw error;
  }
};

export type BoundedRepositoryFileReading =
  | { result: "file"; source: string }
  | { result: "missing" }
  /** The path holds something else, such as a submodule or a broken symlink. */
  | { result: "not-a-file" }
  | { result: "too-large"; size: number };

/**
 * Reads a text file of at most `maxBytes` from a repository, and tells why it
 * did not otherwise: for a file nobody vouched for, such as one at the head of
 * a pull request. The contents API returns a file whole up to 1 MB, so
 * `maxBytes` stays below that.
 */
export const readBoundedRepositoryFile = async (
  octokit: Octokit,
  {
    owner,
    repo,
    path,
    ref,
    maxBytes,
  }: RepositoryFileLocation & { maxBytes: number }
): Promise<BoundedRepositoryFileReading> => {
  try {
    const { data } = await octokit.rest.repos.getContent({
      owner,
      path,
      ref,
      repo,
    });

    if (Array.isArray(data) || data.type !== "file") {
      return { result: "not-a-file" };
    }

    if (data.size > maxBytes) {
      return { result: "too-large", size: data.size };
    }

    if (data.encoding !== "base64") {
      throw new Error(`${owner}/${repo}/${path} came back without its content`);
    }

    return {
      result: "file",
      source: Buffer.from(data.content, "base64").toString("utf-8"),
    };
  } catch (error) {
    if (requestFailure.safeParse(error).data?.status === 404) {
      return { result: "missing" };
    }

    throw error;
  }
};
