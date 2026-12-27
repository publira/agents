import { createRepositoryReadToken } from "@publira/github";

import { loggableFailure, withFields } from "#runtime/log.ts";
import type { Log } from "#runtime/log.ts";

import {
  commentOnRegenerationFailure,
  summarizeRegenerationComment,
} from "./comment-on-regeneration-failure.ts";
import { evaluateRenovateUpdate } from "./evaluate-renovate-update.ts";
import type {
  RegenerationSessionTarget,
  RenovateUpdateSettings,
} from "./evaluate-renovate-update.ts";
import {
  regenerateGeneratedOutput,
  regenerationMovesHead,
  summarizeRegenerationResult,
} from "./regenerate-generated-output.ts";
import type { RegenerateGeneratedOutputResult } from "./regenerate-generated-output.ts";
import { connect } from "./session-options.ts";
import type { SessionOptions } from "./session-options.ts";

export interface RegenerationSessionOptions extends Omit<
  SessionOptions,
  "dryRun"
> {
  settings: RenovateUpdateSettings;
  /** Replaced in tests. */
  jobs?: Partial<{
    comment: typeof commentOnRegenerationFailure;
    evaluate: typeof evaluateRenovateUpdate;
    regenerate: typeof regenerateGeneratedOutput;
  }>;
}

const logResult = (
  log: Log,
  result: RegenerateGeneratedOutputResult,
  evaluationDeferred: boolean
) => {
  for (const summary of summarizeRegenerationResult(result)) {
    if (summary.status === "error") {
      // The target's output stays as it is, like a regeneration that threw.
      log("error", "Generated output regeneration failed", {
        ...summary,
        evaluationDeferred,
      });
    } else {
      log(
        summary.status === "failed" ? "warn" : "info",
        "Generated output regeneration evaluated",
        { ...summary, evaluationDeferred }
      );
    }
  }
};

/**
 * What the session of a regeneration does: regenerates the output, keeps the
 * comment that tells the maintainers of a failure up to date, and, unless the
 * bot moved the head by it, or would in a dry run, evaluates the rest of the
 * pull request, which the evaluation that started the session left to it. A
 * moved head is evaluated on its push. It logs each outcome or failure and
 * does not throw.
 */
export const regenerateAndEvaluate = async (
  target: RegenerationSessionTarget,
  {
    app,
    openSandbox,
    settings,
    log,
    jobs: {
      comment = commentOnRegenerationFailure,
      evaluate = evaluateRenovateUpdate,
      regenerate = regenerateGeneratedOutput,
    } = {},
  }: RegenerationSessionOptions
): Promise<void> => {
  const { installationId, owner, repo, pullNumber } = target;
  const { dryRun } = settings;

  const installationLog = withFields(log, { installation: installationId });

  const regenerationLog = withFields(installationLog, {
    job: "regenerate-generated-output",
    pullRequest: pullNumber,
    dryRun,
    owner,
    repo,
  });

  try {
    const { app: connected, botLogin, octokit } = await connect(app, target);

    try {
      const result = await regenerate(await openSandbox(), target, {
        createReadToken: () => createRepositoryReadToken(connected, target),
        dryRun,
        octokit,
      });

      const deferred = regenerationMovesHead(result);
      logResult(regenerationLog, result, deferred);

      try {
        const commented = await comment({
          botLogin,
          dryRun,
          octokit,
          owner,
          pullNumber,
          repo,
          result,
        });

        regenerationLog(
          "info",
          "Regeneration failure comment evaluated",
          summarizeRegenerationComment(commented)
        );
      } catch (error) {
        // The regeneration stands, and the next one comments again.
        regenerationLog("warn", "Regeneration failure comment not kept", {
          ...loggableFailure.safeParse(error).data,
          modelInvoked: false,
        });
      }

      if (deferred) {
        return;
      }
    } catch (error) {
      // The output stays as it is; the repository's CI tells whether it is
      // stale, and approval waits for CI.
      regenerationLog(
        "error",
        "Generated output regeneration failed",
        loggableFailure.safeParse(error).data
      );
    }

    await evaluate({
      log: installationLog,
      // A head pushed meanwhile may have a regeneration of its own.
      regeneration: { settledHead: target.headSha },
      reviewer: botLogin,
      installationId,
      octokit,
      owner,
      pullNumber,
      repo,
      settings,
    });
  } catch (error) {
    // Nothing is evaluated without the App's clients; the sweep tries again.
    regenerationLog(
      "error",
      "Generated output regeneration failed",
      loggableFailure.safeParse(error).data
    );
  }
};
