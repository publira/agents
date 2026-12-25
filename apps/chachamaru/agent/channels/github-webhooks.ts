import { defineChannel, POST } from "eve/channels";

import { isRegenerating, startSession } from "#agent/lib/start-session.ts";
import type {
  GitHubSessionState,
  SessionWork,
} from "#agent/lib/start-session.ts";
import { getGitHubApp, readGitHubAppConfig } from "#runtime/github-app.ts";
import { createWebhookHandlers } from "#webhooks/handlers.ts";
import { receiveWebhook } from "#webhooks/receive-webhook.ts";

const NO_SESSION_STATE: GitHubSessionState = { work: null };

/**
 * The GitHub App's webhook URL, and the sessions the bot starts for what
 * happens on GitHub. The signature, checked against GITHUB_WEBHOOK_SECRET,
 * authenticates the request; the handlers run jobs, and start a session for
 * those that need a sandbox, as the schedules do through `receive`. The
 * sessions have no channel of their own because eve registers a channel by
 * its routes, and no route should start one.
 */
const githubWebhooks = defineChannel({
  metadata: ({ work }: GitHubSessionState) => ({ work }),
  receive: ({ target: { work } }: { target: { work: SessionWork } }, channel) =>
    startSession(channel, work),
  routes: [
    POST<GitHubSessionState>(
      "/github/webhooks",
      (request, { waitUntil, ...channel }) => {
        const start = async (work: SessionWork) => {
          const { sessionId } = await startSession(channel, work);

          return sessionId;
        };

        return receiveWebhook(request, {
          app: getGitHubApp(),
          handlers: createWebhookHandlers({
            isRegenerating: (head) =>
              isRegenerating(channel.resolveSession, head),
            startLintFix: (target) => start({ job: "lint-fix", target }),
            startRegeneration: (target) =>
              start({ job: "regeneration", target }),
          }),
          webhookSecret: readGitHubAppConfig()?.webhookSecret,
          waitUntil,
        });
      }
    ),
  ],
  state: NO_SESSION_STATE,
});

export default githubWebhooks;
