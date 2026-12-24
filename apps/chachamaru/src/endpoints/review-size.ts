import {
  parseRepositoryName,
  readOptionalRepositoryFile,
} from "@publira/github";
import type { Octokit, RepositoryName } from "@publira/github";
import {
  readReviewSizeDiff,
  REVIEW_SIZE_CONFIG_PATH,
  scoreReviewSize,
} from "@publira/maintenance-policies";

import { readReviewSizeConfig } from "#jobs/review-size-config.ts";
import type { ReviewSizeConfigReading } from "#jobs/review-size-config.ts";
import {
  log as defaultLog,
  loggableFailure,
  withFields,
} from "#runtime/log.ts";
import type { Log } from "#runtime/log.ts";

import { createRepositoryCache } from "./repository-cache.ts";

/**
 * The largest diff the endpoint reads. Vercel refuses a request over 4.5 MB
 * before the bot sees it; this stays below, so that the refusal is the bot's
 * and says what to do.
 */
export const MAX_REVIEW_SIZE_DIFF_BYTES = 4_000_000;

// The endpoint takes anyone's requests, for any repository they name, and each
// read counts against the rate limit of the App that the jobs share.
const CACHE_LIFETIME_MS = 60_000;

/** How many repositories the endpoint remembers at most. */
export const REVIEW_SIZE_CACHE_LIMIT = 1000;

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
 * It takes no credentials, since it only answers for a repository that
 * declares its weights and changes nothing. A repository that does not exist,
 * one the App cannot read, and one without a declaration get the same answer,
 * so that nobody learns which private repositories exist. Diffs of private
 * repositories and of security advisories reach it, so no part of the body may
 * be logged, a path in it included, and neither may the name of a repository
 * that is not known to have a declaration.
 */
export const createReviewSizeEndpoint = ({
  getOctokit,
  log = defaultLog,
  now = Date.now,
}: ReviewSizeEndpointOptions): ((request: Request) => Promise<Response>) => {
  const cacheOptions = {
    lifetime: CACHE_LIFETIME_MS,
    limit: REVIEW_SIZE_CACHE_LIMIT,
    now,
  };

  const readConfig = createRepositoryCache({
    ...cacheOptions,
    async read(repository): Promise<ReviewSizeConfigReading> {
      let octokit: Octokit;

      try {
        octokit = await getOctokit(repository);
      } catch (error) {
        // The App is not installed on it, or it does not exist.
        if (loggableFailure.safeParse(error).data?.status === 404) {
          return { result: "missing" };
        }

        throw error;
      }

      return readReviewSizeConfig(octokit, repository);
    },
  });

  const readGitattributes = createRepositoryCache({
    ...cacheOptions,
    read: async (repository) =>
      readOptionalRepositoryFile(await getOctokit(repository), {
        ...repository,
        path: ".gitattributes",
      }),
  });

  return async (request) => {
    const repository = readRepository(request);

    if (repository === undefined) {
      return refuse(400, "Name the repository as ?repository=owner/name.");
    }

    const body = await readBody(request, MAX_REVIEW_SIZE_DIFF_BYTES);

    if (body === undefined) {
      return refuse(
        413,
        `The diff is over ${MAX_REVIEW_SIZE_DIFF_BYTES} bytes. Leave out the files that score 0, such as lock files and generated output.`
      );
    }

    const requestLog = withFields(log, {
      bytes: body.byteLength,
      endpoint: "review-size",
    });

    const files = readReviewSizeDiff(body.toString("utf-8"));

    if (files === undefined) {
      requestLog("info", "Review size refused: the body is no diff");

      return refuse(400, "Send the output of git diff as the body.");
    }

    let reading: ReviewSizeConfigReading;

    try {
      reading = await readConfig(repository);
    } catch (error) {
      requestLog(
        "error",
        "Review size failed: the weights cannot be read",
        loggableFailure.safeParse(error).data
      );

      return refuse(502, "The repository's weights cannot be read.");
    }

    if (reading.result === "missing") {
      return refuse(
        404,
        `The bot finds no ${REVIEW_SIZE_CONFIG_PATH} on the default branch of such a repository.`
      );
    }

    const endpointLog = withFields(requestLog, {
      repository: `${repository.owner}/${repository.repo}`.toLowerCase(),
    });

    if (reading.result === "invalid") {
      endpointLog("warn", "Review size refused: the weights are invalid", {
        error: reading.reason,
      });

      // The reason can quote the file, which may be a private repository's.
      return refuse(
        422,
        `The repository's ${REVIEW_SIZE_CONFIG_PATH} is invalid, so nothing is scored.`
      );
    }

    let gitattributes: string | undefined;

    try {
      gitattributes = await readGitattributes(repository);
    } catch (error) {
      endpointLog(
        "error",
        "Review size failed: .gitattributes cannot be read",
        loggableFailure.safeParse(error).data
      );

      return refuse(502, "The repository's .gitattributes cannot be read.");
    }

    const { weights } = reading.config;
    const size = scoreReviewSize({ files, gitattributes, weights });

    endpointLog("info", "Review size scored", {
      label: size.label,
      score: size.score,
    });

    return Response.json(size);
  };
};
