import { defineChannel, POST } from "eve/channels";
import { start as startWorkflow } from "eve/workflow/api";

import { isRegenerating, startSession } from "#agent/lib/start-session.ts";
import type {
  GitHubSessionState,
  SessionWork,
} from "#agent/lib/start-session.ts";
import { handleWebhookDelivery } from "#agent/lib/webhook-delivery.ts";
import { getGitHubApp, readGitHubAppConfig } from "#runtime/github-app.ts";
import {
  createSessionWebhookHandlers,
  createWebhookStepHandlers,
} from "#webhooks/handlers.ts";
import {
  combineWebhookHandlers,
  receiveWebhook,
} from "#webhooks/receive-webhook.ts";
import type { WebhookStep } from "#webhooks/receive-webhook.ts";

const NO_SESSION_STATE: GitHubSessionState = { work: null };

// `eve dev`, which sets the variable, cannot start a workflow function.
const canStartWorkflows = () => process.env.EVE_DEV !== "1";

const startDeliveryWorkflow = async (steps: readonly WebhookStep[]) => {
  const { runId } = await startWorkflow(handleWebhookDelivery, [steps]);

  return runId;
};

/**
 * The GitHub App's webhook URL, and the sessions the bot starts for what
 * happens on GitHub. The signature, checked against GITHUB_WEBHOOK_SECRET,
 * authenticates the request. The route starts a workflow that runs the
 * event's handlers as steps, so one that fails is tried again; under
 * `eve dev` they run in the request's function instead. The handlers of the
 * Renovate updates always run there, since they start a session for the jobs
 * that need a sandbox, as the schedules do through `receive`, and only a
 * route can. The sessions have no channel of their own because eve registers
 * a channel by its routes, and no route should start one.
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

        const sessionHandlers = createSessionWebhookHandlers({
          isRegenerating: (head) =>
            isRegenerating(channel.resolveSession, head),
          startLintFix: (target) => start({ job: "lint-fix", target }),
          startRegeneration: (target) => start({ job: "regeneration", target }),
        });

        const stepHandlers = createWebhookStepHandlers();

        return receiveWebhook(request, {
          app: getGitHubApp(),
          webhookSecret: readGitHubAppConfig()?.webhookSecret,
          waitUntil,
          ...(canStartWorkflows()
            ? {
                handlers: sessionHandlers,
                workflow: {
                  handlers: stepHandlers,
                  start: startDeliveryWorkflow,
                },
              }
            : {
                handlers: combineWebhookHandlers(
                  sessionHandlers,
                  ...Object.values(stepHandlers)
                ),
              }),
        });
      }
    ),
  ],
  state: NO_SESSION_STATE,
});

export default githubWebhooks;
