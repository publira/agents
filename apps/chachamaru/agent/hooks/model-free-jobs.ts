import { defineHook } from "eve/hooks";

import { sessionOptions } from "#agent/lib/session-options.ts";
import { workOf } from "#agent/lib/session-target.ts";
import { regenerateAndEvaluate } from "#jobs/regeneration-session.ts";
import { updateAgentSkillsAndLog } from "#jobs/update-agent-skills.ts";
import { log } from "#runtime/log.ts";

// The names the jobs log under.
const JOB_NAMES = {
  regeneration: "regenerate-generated-output",
  "skills-update": "update-agent-skills",
};

/**
 * The jobs that need a session's sandbox but no model: the regeneration of
 * generated output and the agent skills update. Each runs before the first
 * model call and then ends the session, so none is made.
 */
export default defineHook({
  events: {
    "model.requested"(_event, ctx) {
      const work = workOf(ctx);

      if (work === undefined || work.job === "lint-fix") {
        return;
      }

      // eve does not run a hook again that an interruption cut off, so the
      // turn can go on although `turn.started` did not end the session.
      log("error", "Session interrupted before its job was done", {
        ...("headSha" in work.target && {
          headSha: work.target.headSha,
          pullRequest: work.target.pullNumber,
        }),
        installation: work.target.installationId,
        job: JOB_NAMES[work.job],
        owner: work.target.owner,
        repo: work.target.repo,
        session: ctx.session.id,
      });
      ctx.end("The job was interrupted.");
    },
    async "turn.started"(_event, ctx) {
      const work = workOf(ctx);

      if (work?.job === "regeneration") {
        await regenerateAndEvaluate(work.target, sessionOptions(ctx));
        ctx.end("The regeneration is done.");
      } else if (work?.job === "skills-update") {
        await updateAgentSkillsAndLog(work.target, sessionOptions(ctx));
        ctx.end("The skills update is done.");
      }
    },
  },
});
