/** How many attempts at a delivery are made in all, the first included. */
export const MAX_WEBHOOK_DELIVERY_ATTEMPTS = 3;

/** What GitHub records of one attempt at a delivery. */
export interface RecordedWebhookAttempt {
  /** The same for every attempt at a delivery. */
  guid: string;
  deliveredAt: Date;
  /** Whether it repeats an earlier attempt, instead of being the first. */
  redelivery: boolean;
  statusCode: number;
}

export interface WebhookRedeliveryDecision<
  TAttempt extends RecordedWebhookAttempt,
> {
  /** `give-up` once the delivery had all of its attempts. */
  action: "give-up" | "redeliver";
  /** The latest attempt, which a redelivery repeats. */
  latest: TAttempt;
  /** How many attempts were made. */
  attempts: number;
}

// As GitHub tells a successful delivery from a failed one.
const succeeded = ({ statusCode }: RecordedWebhookAttempt) =>
  statusCode >= 200 && statusCode < 400;

/**
 * Decides which deliveries GitHub is asked to make again, from the attempts
 * it recorded since some time: those of which every attempt failed, until
 * {@link MAX_WEBHOOK_DELIVERY_ATTEMPTS} were made. A delivery that needs
 * nothing gets no decision. The decisions start with the delivery whose
 * latest attempt is the oldest.
 *
 * The recorded attempts are the only count there is, so a delivery whose
 * first attempt is not among them gets no decision either. Its count would
 * drop again as its attempts grow too old to be listed, and it would be
 * requested forever.
 */
export const decideWebhookRedeliveries = <
  TAttempt extends RecordedWebhookAttempt,
>(
  recorded: readonly TAttempt[]
): WebhookRedeliveryDecision<TAttempt>[] =>
  [...Map.groupBy(recorded, ({ guid }) => guid).values()]
    .flatMap((attempts): WebhookRedeliveryDecision<TAttempt>[] => {
      const latest = attempts
        .toSorted((a, b) => a.deliveredAt.getTime() - b.deliveredAt.getTime())
        .at(-1);

      if (
        latest === undefined ||
        attempts.some(succeeded) ||
        attempts.every(({ redelivery }) => redelivery)
      ) {
        return [];
      }

      return [
        {
          action:
            attempts.length < MAX_WEBHOOK_DELIVERY_ATTEMPTS
              ? "redeliver"
              : "give-up",
          attempts: attempts.length,
          latest,
        },
      ];
    })
    .toSorted(
      (a, b) => a.latest.deliveredAt.getTime() - b.latest.deliveredAt.getTime()
    );
