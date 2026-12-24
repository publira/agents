import {
  parseRepositoryName,
  readOptionalRepositoryFile,
} from "@publira/github";
import type { Octokit, RepositoryName } from "@publira/github";
import {
  findReviewSizeWeights,
  readReviewSizeDiff,
  scoreReviewSize,
} from "@publira/maintenance-policies";

import {
  log as defaultLog,
  loggableFailure,
  withFields,
} from "#runtime/log.ts";
import type { Log } from "#runtime/log.ts";

/**
 * The largest diff the endpoint reads. Vercel refuses a request over 4.5 MB
 * before the bot sees it; this stays below, so that the refusal is the bot's
 * and says what to do.
 */
export const MAX_REVIEW_SIZE_DIFF_BYTES = 4_000_000;

// The endpoint takes anyone's requests, and each read of `.gitattributes`
// counts against the rate limit of the App that the jobs share.
const GITATTRIBUTES_LIFETIME_MS = 60_000;

const refuse = (status: number, error: string): Response =>
  Response.json({ error }, { status });

/** The repository a request names, or `undefined` without a valid one. */
const readRepository = (request: Request): RepositoryName | undefined => {
  const name = new URL(request.url).searchParams.get("repository");

  try {
    return name === null ? undefined : parseRepositoryName(name);
  } catch {
    return undefined;
  }
};

/** Reads a request's body, or stops and returns `undefined` over the limit. */
const readBody = async (
  request: Request,
  limit: number
): Promise<Buffer | undefined> => {
  const chunks: Uint8Array[] = [];
  let length = 0;

  for await (const chunk of request.body ?? []) {
    length += chunk.byteLength;

    if (length > limit) {
      return undefined;
    }

    chunks.push(chunk);
  }

  return Buffer.concat(chunks);
};

export interface ReviewSizeEndpointOptions {
  /** Returns the client that reads a repository. */
  getOctokit: (repository: RepositoryName) => Octokit | Promise<Octokit>;
  log?: Log;
  /** The current time, in milliseconds since the epoch. */
  now?: () => number;
}

/**
 * Creates the endpoint that scores the diff in a request's body for the
 * repository its `repository` parameter names, with the score and the label
 * that the job labelling pull requests gives the same changes.
 *
 * It takes no credentials, since the weights are public and it changes
 * nothing. Diffs of private repositories and of security advisories reach
 * it, so no part of the body may be logged, a path in it included.
 */
export const createReviewSizeEndpoint = ({
  getOctokit,
  log = defaultLog,
  now = Date.now,
}: ReviewSizeEndpointOptions): ((request: Request) => Promise<Response>) => {
  const cache = new Map<
    string,
    { content: Promise<string | undefined>; expiresAt: number }
  >();

  const readGitattributes = async (repository: RepositoryName) => {
    const octokit = await getOctokit(repository);

    return readOptionalRepositoryFile(octokit, {
      ...repository,
      path: ".gitattributes",
    });
  };

  const readCachedGitattributes = async (
    key: string,
    repository: RepositoryName
  ) => {
    const cached = cache.get(key);

    if (cached !== undefined && cached.expiresAt > now()) {
      return cached.content;
    }

    const content = readGitattributes(repository);
    cache.set(key, { content, expiresAt: now() + GITATTRIBUTES_LIFETIME_MS });

    try {
      return await content;
    } catch (error) {
      // Ask again next time rather than keep the failure.
      cache.delete(key);
      throw error;
    }
  };

  return async (request) => {
    const repository = readRepository(request);

    if (repository === undefined) {
      return refuse(400, "Name the repository as ?repository=owner/name.");
    }

    const weights = findReviewSizeWeights(repository);

    if (weights === undefined) {
      return refuse(404, "The bot has no review size weights for it.");
    }

    const body = await readBody(request, MAX_REVIEW_SIZE_DIFF_BYTES);

    if (body === undefined) {
      return refuse(
        413,
        `The diff is over ${MAX_REVIEW_SIZE_DIFF_BYTES} bytes. Leave out the files that score 0, such as lock files and generated output.`
      );
    }

    // The caller spells the name, and its case is not GitHub's.
    const key = `${repository.owner}/${repository.repo}`.toLowerCase();

    const endpointLog = withFields(log, {
      bytes: body.byteLength,
      endpoint: "review-size",
      repository: key,
    });

    const files = readReviewSizeDiff(body.toString("utf-8"));

    if (files === undefined) {
      endpointLog("info", "Review size refused: the body is no diff");

      return refuse(400, "Send the output of git diff as the body.");
    }

    let gitattributes: string | undefined;

    try {
      gitattributes = await readCachedGitattributes(key, repository);
    } catch (error) {
      endpointLog(
        "error",
        "Review size failed: .gitattributes cannot be read",
        loggableFailure.safeParse(error).data
      );

      return refuse(502, "The repository's .gitattributes cannot be read.");
    }

    const size = scoreReviewSize({ files, gitattributes, weights });

    endpointLog("info", "Review size scored", {
      label: size.label,
      score: size.score,
    });

    return Response.json(size);
  };
};
