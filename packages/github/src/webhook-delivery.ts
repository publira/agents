import type { Octokit } from "@octokit/rest";

/** One attempt of GitHub's to deliver an event to the App's webhook. */
export interface WebhookDeliveryAttempt {
  /**
   * The attempt's own ID, which names it in a request. It is a string because
   * GitHub's IDs exceed the integers that a `number` holds exactly.
   */
  id: string;
  /**
   * The ID of the delivery, which GitHub sends as `X-GitHub-Delivery`. A
   * redelivery keeps the one of the delivery it repeats.
   */
  guid: string;
  deliveredAt: Date;
  /** Whether it repeats an earlier attempt, instead of being the first. */
  redelivery: boolean;
  /** The status the webhook answered with, or GitHub's own without an answer. */
  statusCode: number;
  event: string;
  action: string | null;
}

/**
 * Lists the attempts to deliver the App's events since a time, the newest
 * first. The client has to authenticate as the App itself
 * (`GitHubApp.octokit`), not as an installation.
 */
export const listAppWebhookDeliveries = async (
  appOctokit: Octokit,
  { since }: { since: Date }
): Promise<WebhookDeliveryAttempt[]> => {
  const deliveries = await appOctokit.paginate(
    appOctokit.rest.apps.listWebhookDeliveries,
    { per_page: 100 },
    ({ data }, done) => {
      const oldest = data.at(-1);

      // GitHub keeps the deliveries of several days, and takes no time to
      // list them from.
      if (oldest !== undefined && new Date(oldest.delivered_at) < since) {
        done();
      }

      return data;
    }
  );

  return deliveries
    .map((delivery) => ({
      action: delivery.action,
      deliveredAt: new Date(delivery.delivered_at),
      event: delivery.event,
      guid: delivery.guid,
      id: String(delivery.id),
      redelivery: delivery.redelivery,
      statusCode: delivery.status_code,
    }))
    .filter(({ deliveredAt }) => deliveredAt >= since);
};

/**
 * Asks GitHub to deliver an event again, by the ID of one of its attempts.
 * GitHub accepts the request and makes the attempt later, so the outcome
 * shows only in {@link listAppWebhookDeliveries}. The client has to
 * authenticate as the App itself.
 */
export const redeliverAppWebhookDelivery = async (
  appOctokit: Octokit,
  { id }: Pick<WebhookDeliveryAttempt, "id">
): Promise<void> => {
  // Octokit's own method takes the ID as a `number` only.
  await appOctokit.request(
    `POST /app/hook/deliveries/${encodeURIComponent(id)}/attempts`
  );
};
