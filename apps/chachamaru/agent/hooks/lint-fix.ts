import { defineHook } from "eve/hooks";
import type { HookContext } from "eve/hooks";

import { lintFixState } from "#agent/lib/lint-fix/state.ts";
import { lintFixTargetOf } from "#agent/lib/lint-fix/target.ts";
import { environment } from "#agent/sandbox.ts";
import {
  countSteps,
  describeFailedCall,
  readLintFindingsOutcome,
} from "#ai/lint-findings.ts";
import type { LintFindingsStopReason } from "#ai/lint-findings.ts";
import {
  finishLintFixAndLog,
  prepareLintFixAndLog,
} from "#jobs/lint-fix-session.ts";
import { getGitHubApp } from "#runtime/github-app.ts";
import { log, withFields } from "#runtime/log.ts";
import { readSettings } from "#runtime/settings.ts";
import { createSessionSandbox } from "#sandbox/session.ts";

// How long the model may keep starting steps, its tool calls included; the
// step under way when this runs out is the last. A file the model fixes is
// checked again, so fixing the findings in several files takes minutes.
const MODEL_WORK_MS = 300_000;

// How many steps, each a model call, the model may take. eve has a limit of
// its own for a turn, whose default changes between its versions.
const MODEL_STEPS = 100;

const exceededLimit = (
  steps: number,
  elapsedMs: number
): LintFindingsStopReason | undefined => {
  if (steps >= MODEL_STEPS) {
    return "steps";
  }

  return elapsedMs >= MODEL_WORK_MS ? "time" : undefined;
};

const sessionOptions = (ctx: HookContext) => {
  const sessionLog = withFields(log, { session: ctx.session.id });

  return {
    app: getGitHubApp(),
    dryRun: readSettings(sessionLog).dryRun,
    log: sessionLog,
    openSandbox: async () =>
      createSessionSandbox(await ctx.getSandbox(environment)),
  };
};

/**
 * The lint fix around the model, in a session of its own. The job works on
 * the session's sandbox before the first model call and after the last; the
 * model only changes files in it.
 */
export default defineHook({
  events: {
    "model.requested"(event, ctx) {
      const target = lintFixTargetOf(ctx);

      if (target === undefined) {
        return;
      }

      const { attempt, startedAt } = lintFixState.get();

      // eve does not run a hook again that an interruption cut off, so the
      // turn can go on without what `turn.started` prepares.
      if (attempt === undefined) {
        log("error", "Lint fix failed", {
          error: "the session was interrupted before the model",
          headSha: target.headSha,
          installation: target.installationId,
          job: "apply-lint-fixes",
          owner: target.owner,
          pullRequest: target.pullNumber,
          repo: target.repo,
          session: ctx.session.id,
        });
        ctx.end("Nothing was prepared for the model.");

        return;
      }

      const stopReason = exceededLimit(
        countSteps(ctx.view, event.scope?.turnId),
        Date.now() - startedAt
      );

      if (stopReason !== undefined) {
        lintFixState.update((state) => ({ ...state, stopReason }));
        ctx.cancel(`The model is out of ${stopReason}.`);
      }
    },
    "model.retried"(event, ctx) {
      if (lintFixTargetOf(ctx) !== undefined) {
        lintFixState.update((state) => ({
          ...state,
          failedCalls: [
            ...state.failedCalls,
            describeFailedCall(event.data.error),
          ],
        }));
      }
    },
    "model.settled"(event, ctx) {
      const { error } = event.data;

      if (lintFixTargetOf(ctx) !== undefined && error !== undefined) {
        lintFixState.update((state) => ({
          ...state,
          failedCalls: [...state.failedCalls, describeFailedCall(error)],
        }));
      }
    },
    async "turn.settled"(event, ctx) {
      const target = lintFixTargetOf(ctx);

      if (target === undefined) {
        return;
      }

      const { attempt, failedCalls, stopReason } = lintFixState.get();

      if (attempt !== undefined) {
        await finishLintFixAndLog(
          target,
          {
            outcome: readLintFindingsOutcome(ctx.view, event.data, {
              failedCalls,
              stopReason,
            }),
            attempt,
          },
          sessionOptions(ctx)
        );
      }

      // The session is for this head alone; its sandbox goes with it.
      ctx.end("The lint fix is settled.");
    },
    async "turn.started"(_event, ctx) {
      const target = lintFixTargetOf(ctx);

      if (target === undefined) {
        return;
      }

      const attempt = await prepareLintFixAndLog(target, sessionOptions(ctx));

      if (attempt === undefined) {
        ctx.end("Nothing is left for the model.");

        return;
      }

      lintFixState.update((state) => ({
        ...state,
        startedAt: Date.now(),
        attempt,
      }));
    },
  },
});
