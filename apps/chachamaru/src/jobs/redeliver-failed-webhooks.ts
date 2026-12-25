import {
  listAppWebhookDeliveries,
  redeliverAppWebhookDelivery,
} from "@publira/github";
import type { Octokit, WebhookDeliveryAttempt } from "@publira/github";
import { decideWebhookRedeliveries } from "@publira/maintenance-policies";
import type { WebhookRedeliveryDecision } from "@publira/maintenance-policies";

import { loggableFailure, withFields } from "#runtime/log.ts";
import type { Log, LogFields } from "#runtime/log.ts";

/**
 * How far back a run reads the deliveries. The schedule runs every hour, so
 * a failed delivery is seen by three runs: two that can request it again, up
 * to `MAX_WEBHOOK_DELIVERY_ATTEMPTS`, and one more that makes up for a run
 * that was missed, or tells that the bot gave up.
 */
export const REDELIVERY_WINDOW_MS = 3 * 60 * 60 * 1000;

export interface RedeliverFailedWebhooksOptions {
  /** Authenticated as the App itself, not as an installation. */
  octokit: Octokit;
  log: Log;
  /** Logs what it would redeliver and requests nothing. */
  dryRun?: boolean;
  now?: Date;
}

type RedeliveryStatus =
  | "failed"
  | "gave-up"
  | "redelivered"
  | "would-redeliver";

/**
 * Asks GitHub to deliver again the App's webhook deliveries that failed, as
 * `decideWebhookRedeliveries` decides from the attempts GitHub recorded in
 * the last {@link REDELIVERY_WINDOW_MS}. GitHub does not do so by itself. It
 * logs a line for each delivery it decided on and one with the counts.
 *
 * GitHub's list is the only record, so a request that failed is not made
 * again here: the next run sees whether it led to an attempt. A failure to
 * request one delivery is logged, and the others still go on.
 */
export const redeliverFailedWebhooks = async ({
  octokit,
  log,
  dryRun = false,
  now = new Date(),
}: RedeliverFailedWebhooksOptions): Promise<void> => {
  const jobLog = withFields(log, {
    job: "redeliver-failed-webhooks",
    modelInvoked: false,
    dryRun,
  });

  const redeliver = async ({
    action,
    latest,
  }: WebhookRedeliveryDecision<WebhookDeliveryAttempt>): Promise<
    LogFields & { status: RedeliveryStatus }
  > => {
    if (action === "give-up") {
      return { status: "gave-up" };
    }

    if (dryRun) {
      return { status: "would-redeliver" };
    }

    try {
      await redeliverAppWebhookDelivery(octokit, latest);

      return { status: "redelivered" };
    } catch (error) {
      const failure = loggableFailure.safeParse(error).data;

      return {
        error: failure?.error ?? String(error),
        errorStatus: failure?.status,
        status: "failed",
      };
    }
  };

  try {
    const recorded = await listAppWebhookDeliveries(octokit, {
      since: new Date(now.getTime() - REDELIVERY_WINDOW_MS),
    });

    const counts: Record<RedeliveryStatus, number> = {
      failed: 0,
      "gave-up": 0,
      redelivered: 0,
      "would-redeliver": 0,
    };

    for (const decision of decideWebhookRedeliveries(recorded)) {
      // oxlint-disable-next-line no-await-in-loop -- GitHub asks for writes one at a time
      const result = await redeliver(decision);
      const { attempts, latest } = decision;

      counts[result.status] += 1;
      jobLog(
        result.status === "failed" ? "error" : "info",
        "Failed webhook delivery evaluated",
        {
          action: latest.action,
          event: latest.event,
          guid: latest.guid,
          statusCode: latest.statusCode,
          attempts,
          ...result,
        }
      );
    }

    jobLog("info", "Webhook deliveries checked", {
      deliveries: new Set(recorded.map(({ guid }) => guid)).size,
      failed: counts.failed,
      gaveUp: counts["gave-up"],
      redelivered: counts.redelivered,
      wouldRedeliver: counts["would-redeliver"],
    });
  } catch (error) {
    const failure = loggableFailure.safeParse(error).data;

    jobLog("error", "Webhook deliveries could not be checked", {
      error: failure?.error ?? String(error),
      errorStatus: failure?.status,
    });
  }
};
