import { FatalError, getStepMetadata, RetryableError } from "eve/workflow";

import { getGitHubApp } from "#runtime/github-app.ts";
import { createWebhookStepHandlers } from "#webhooks/handlers.ts";
import type { WebhookStep } from "#webhooks/receive-webhook.ts";
import { runWebhookStep } from "#webhooks/run-webhook-step.ts";

/**
 * One handler of a delivery, as a step: eve makes each attempt in a function
 * of its own, and makes another after one that failed or that the function's
 * end cut off. A step's arguments are stored with the run, so it gets the
 * delivery as the handler reads it and creates the App's client itself.
 */
// oxlint-disable-next-line func-style -- eve takes a directive only in a function declaration
async function runWebhookHandler(step: WebhookStep): Promise<void> {
  "use step";

  const { attempt, maxAttempts } = getStepMetadata();

  const result = await runWebhookStep({
    app: getGitHubApp(),
    handlers: createWebhookStepHandlers(),
    attempt,
    maxAttempts,
    step,
  });

  if (result.status === "retry") {
    // eve's own wait between attempts is a second, which is the clients'.
    throw new RetryableError(result.error, { retryAfter: result.waitMs });
  }

  if (result.status === "abandoned") {
    throw new FatalError(result.error);
  }
}

/**
 * The workflow of one webhook delivery, which the route starts before it
 * answers GitHub. The handlers run at the same time, each as a step of its
 * own, so one that fails is tried again without the others.
 */
// oxlint-disable-next-line func-style -- eve takes a directive only in a function declaration
export async function handleWebhookDelivery(
  steps: readonly WebhookStep[]
): Promise<void> {
  "use workflow";

  const results = await Promise.allSettled(
    steps.map((step) => runWebhookHandler(step))
  );

  const failed = results.filter((result) => result.status === "rejected");

  if (failed.length > 0) {
    // The steps logged their failures; this marks the run as failed.
    throw new FatalError(
      `${failed.length} of ${steps.length} webhook handlers failed`
    );
  }
}
