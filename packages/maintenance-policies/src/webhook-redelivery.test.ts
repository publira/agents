import { describe, expect, it } from "vitest";

import { decideWebhookRedeliveries } from "./webhook-redelivery.ts";

const attempt = (
  guid: string,
  time: string,
  statusCode: number,
  redelivery = false
) => ({
  deliveredAt: new Date(`2026-12-25T${time}:00Z`),
  guid,
  redelivery,
  statusCode,
});

describe(decideWebhookRedeliveries, () => {
  it("redelivers the latest attempt of a delivery that only failed", () => {
    const first = attempt("a", "08:00", 503);
    const second = attempt("a", "08:45", 504, true);

    expect(decideWebhookRedeliveries([first])).toStrictEqual([
      { action: "redeliver", attempts: 1, latest: first },
    ]);
    expect(decideWebhookRedeliveries([second, first])).toStrictEqual([
      { action: "redeliver", attempts: 2, latest: second },
    ]);
    expect(decideWebhookRedeliveries([first, second])).toStrictEqual([
      { action: "redeliver", attempts: 2, latest: second },
    ]);
  });

  it("gives up once a delivery had all of its attempts", () => {
    const latest = attempt("a", "09:45", 500, true);

    expect(
      decideWebhookRedeliveries([
        latest,
        attempt("a", "08:45", 500, true),
        attempt("a", "08:00", 500),
      ])
    ).toStrictEqual([{ action: "give-up", attempts: 3, latest }]);
  });

  it.each([
    ["the only attempt", [attempt("a", "08:00", 202)]],
    ["an attempt answered without content", [attempt("a", "08:00", 204)]],
    [
      "a later attempt",
      [attempt("a", "08:45", 202, true), attempt("a", "08:00", 503)],
    ],
    [
      "an attempt before a failed one",
      [attempt("a", "08:45", 503, true), attempt("a", "08:00", 202)],
    ],
  ])("leaves a delivery alone when %s succeeded", (_, recorded) => {
    expect(decideWebhookRedeliveries(recorded)).toStrictEqual([]);
  });

  it("counts an attempt without a usable answer as failed", () => {
    expect(decideWebhookRedeliveries([attempt("a", "08:00", 0)])).toHaveLength(
      1
    );
  });

  it("leaves a delivery whose first attempt is not recorded alone", () => {
    expect(
      decideWebhookRedeliveries([
        attempt("a", "09:45", 503, true),
        attempt("a", "08:45", 503, true),
      ])
    ).toStrictEqual([]);
  });

  it("decides on each delivery by itself, the oldest first", () => {
    expect(
      decideWebhookRedeliveries([
        attempt("c", "09:00", 503),
        attempt("b", "08:30", 202),
        attempt("a", "08:00", 503),
      ]).map(({ latest }) => latest.guid)
    ).toStrictEqual(["a", "c"]);
  });
});
