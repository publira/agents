import { defineChannel, POST } from "eve/channels";

import { startLintFixSession } from "#agent/lib/start-lint-fix.ts";
import type { GitHubSessionState } from "#agent/lib/start-lint-fix.ts";
import type { LintFixSessionTarget } from "#jobs/lint-fix-session.ts";
import { getGitHubApp, readGitHubAppConfig } from "#runtime/github-app.ts";
import { createWebhookHandlers } from "#webhooks/handlers.ts";
import { receiveWebhook } from "#webhooks/receive-webhook.ts";

const NO_SESSION_STATE: GitHubSessionState = { lintFix: null };

/**
 * The GitHub App's webhook URL, and the sessions the bot starts for what
 * happens on GitHub. The signature, checked against GITHUB_WEBHOOK_SECRET,
 * authenticates the request; the handlers run jobs, and start a session for
 * the lint fix only, as the hourly sweep does through `receive`. A lint fix
 * has no channel of its own because eve registers a channel by its routes,
 * and no route should start one.
 */
const githubWebhooks = defineChannel({
  metadata: ({ lintFix }: GitHubSessionState) => ({ lintFix }),
  receive: ({ target }: { target: LintFixSessionTarget }, channel) =>
    startLintFixSession(channel, target),
  routes: [
    POST<GitHubSessionState>(
      "/github/webhooks",
      (request, { waitUntil, ...channel }) =>
        receiveWebhook(request, {
          app: getGitHubApp(),
          handlers: createWebhookHandlers({
            startLintFix: async (target) => {
              const { sessionId } = await startLintFixSession(channel, target);

              return sessionId;
            },
          }),
          webhookSecret: readGitHubAppConfig()?.webhookSecret,
          waitUntil,
        })
    ),
  ],
  state: NO_SESSION_STATE,
});

export default githubWebhooks;
