import { getRequestedWait, requestFailure } from "@publira/github";
import type { GitHubApp, RequestFailure } from "@publira/github";

import {
  log as defaultLog,
  loggableFailure,
  withFields,
} from "#runtime/log.ts";
import type { Log, LogFields } from "#runtime/log.ts";

import { WebhookPayloadError } from "./receive-webhook.ts";
import type { WebhookHandlerSets, WebhookStep } from "./receive-webhook.ts";

const MINUTE_MS = 60_000;

// GitHub's primary rate limit resets within the hour, and no wait it names
// is longer.
const MAX_WAIT_MS = 60 * MINUTE_MS;

export interface RunWebhookStepOptions {
  /** `undefined` when the GitHub App is not configured. */
  app: GitHubApp | undefined;
  handlers: WebhookHandlerSets;
  step: WebhookStep;
  /** Which attempt at the step this is, from 1. */
  attempt: number;
  /** How many attempts the step gets. */
  maxAttempts: number;
  /** The current time, in milliseconds since the epoch. */
  now?: () => number;
  log?: Log;
}

/** How one attempt at a step ended, and what follows from it. */
export type WebhookStepResult =
  | { status: "handled" }
  /** It failed, and is to be tried again once `waitMs` have passed. */
  | { status: "retry"; error: string; waitMs: number }
  /** It failed, and no further attempt is made. */
  | { status: "abandoned"; error: string };

/**
 * How long a failed attempt waits for the next. The clients already tried a
 * failed read again within seconds, so the next attempt waits a minute, and
 * twice as long after each: GitHub asks for at least a minute after a rate
 * limit that names no wait. It waits longer when GitHub names a longer wait.
 */
const waitAfter = (
  failed: RequestFailure | undefined,
  attempt: number,
  now: number
): number =>
  Math.min(
    MAX_WAIT_MS,
    Math.max(
      (failed && getRequestedWait(failed, now)) ?? 0,
      MINUTE_MS * 2 ** (attempt - 1)
    )
  );

/**
 * Makes one attempt at a step of a delivery's workflow: it runs the handler
 * on the delivery as it reads it, and logs how the attempt ended. Whatever
 * runs the steps makes the next attempt, so this neither waits nor throws.
 */
export const runWebhookStep = async ({
  app,
  handlers,
  step: { delivery, handler: name },
  attempt,
  maxAttempts,
  now = Date.now,
  log = defaultLog,
}: RunWebhookStepOptions): Promise<WebhookStepResult> => {
  // The handler's lines name the delivery and the attempt they come from.
  const stepLog = withFields(log, {
    attempt,
    delivery: delivery.id,
    event: delivery.name,
    handler: name,
  });

  const abandon = (
    error: string,
    failure: LogFields = {}
  ): WebhookStepResult => {
    stepLog("error", "Webhook handler failed", {
      ...failure,
      error,
      maxAttempts,
    });

    return { error, status: "abandoned" };
  };

  if (app === undefined) {
    return abandon("The GitHub App is not configured");
  }

  const set = Object.hasOwn(handlers, name) ? handlers[name] : undefined;

  const handler =
    set !== undefined && Object.hasOwn(set, delivery.name)
      ? set[delivery.name]
      : undefined;

  if (handler === undefined) {
    // The deployment that took the delivery had the handler.
    return abandon("The handler does not exist");
  }

  try {
    await handler(delivery, { app, log: stepLog });
  } catch (error) {
    const failure = loggableFailure.safeParse(error).data;
    const message = failure?.error ?? "The handler failed";

    if (error instanceof WebhookPayloadError || attempt >= maxAttempts) {
      return abandon(message, failure);
    }

    const waitMs = waitAfter(
      requestFailure.safeParse(error).data,
      attempt,
      now()
    );

    stepLog("warn", "Webhook handler failed; it is tried again", {
      ...failure,
      maxAttempts,
      retryInSeconds: Math.ceil(waitMs / 1000),
    });

    return { error: message, status: "retry", waitMs };
  }

  stepLog("info", "Webhook handled");

  return { status: "handled" };
};
