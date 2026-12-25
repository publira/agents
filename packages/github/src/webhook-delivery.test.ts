import { generateKeyPairSync } from "node:crypto";

import { describe, expect, it } from "vitest";

import { createGitHubApp } from "./app.ts";
import { dynamic, fakeGitHub } from "./fake-github.ts";
import type { FakeRoute } from "./fake-github.ts";
import {
  listAppWebhookDeliveries,
  redeliverAppWebhookDelivery,
} from "./webhook-delivery.ts";

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { format: "pem", type: "pkcs1" },
  publicKeyEncoding: { format: "pem", type: "spki" },
});

const connect = (routes: Readonly<Record<string, FakeRoute>>) => {
  const github = fakeGitHub(routes);

  const { octokit } = createGitHubApp({
    appId: 123,
    fetch: github.fetch,
    requestPolicy: { retryDelay: 0 },
    privateKey,
  });

  return { github, octokit };
};

const LIST = "GET /app/hook/deliveries";
const SINCE = new Date("2026-12-25T07:45:00Z");

const delivery = (id: number, deliveredAt: string) => ({
  action: "closed",
  delivered_at: deliveredAt,
  event: "issues",
  guid: `guid-${id}`,
  redelivery: false,
  status_code: 503,
  id,
});

const page = (deliveries: ReturnType<typeof delivery>[], next?: string) =>
  Response.json(deliveries, {
    headers:
      next === undefined
        ? {}
        : {
            link: `<https://api.github.com/app/hook/deliveries?per_page=100&cursor=${next}>; rel="next"`,
          },
  });

describe(listAppWebhookDeliveries, () => {
  it("reads the pages back to the given time and no further", async () => {
    const { github, octokit } = connect({
      [LIST]: dynamic(({ url }) => {
        switch (url.searchParams.get("cursor")) {
          case null: {
            return page([delivery(4, "2026-12-25T10:00:00Z")], "second");
          }

          case "second": {
            return page(
              [
                delivery(3, "2026-12-25T07:45:00Z"),
                delivery(2, "2026-12-25T07:44:59Z"),
              ],
              "third"
            );
          }

          default: {
            return page([delivery(1, "2026-12-25T07:00:00Z")]);
          }
        }
      }),
    });

    const deliveries = await listAppWebhookDeliveries(octokit, {
      since: SINCE,
    });

    expect(deliveries).toStrictEqual([
      {
        action: "closed",
        deliveredAt: new Date("2026-12-25T10:00:00Z"),
        event: "issues",
        guid: "guid-4",
        id: "4",
        redelivery: false,
        statusCode: 503,
      },
      {
        action: "closed",
        deliveredAt: new Date("2026-12-25T07:45:00Z"),
        event: "issues",
        guid: "guid-3",
        id: "3",
        redelivery: false,
        statusCode: 503,
      },
    ]);
    expect(github.routes).toStrictEqual([LIST, LIST]);
  });

  it("authenticates as the App", async () => {
    const { github, octokit } = connect({ [LIST]: [] });

    await expect(
      listAppWebhookDeliveries(octokit, { since: SINCE })
    ).resolves.toStrictEqual([]);
    expect(github.requests[0]?.headers.get("authorization")).toMatch(
      /^bearer [\w-]+\.[\w-]+\.[\w-]+$/u
    );
  });

  it("keeps every digit of an ID that a number does not hold", async () => {
    // `JSON.stringify` cannot write the ID as a number, as GitHub does.
    const body = JSON.stringify([
      { ...delivery(1, "2026-12-25T10:00:00Z"), id: "ID" },
    ]).replace('"ID"', "2092012345678901249");

    const { octokit } = connect({
      [LIST]: new Response(body, {
        headers: { "content-type": "application/json" },
      }),
    });

    const [attempt] = await listAppWebhookDeliveries(octokit, {
      since: SINCE,
    });

    expect(attempt?.id).toBe("2092012345678901249");
  });
});

describe(redeliverAppWebhookDelivery, () => {
  const id = "2092012345678901249";
  const route = `POST /app/hook/deliveries/${id}/attempts`;

  it("asks for another attempt as the App", async () => {
    const { github, octokit } = connect({
      [route]: Response.json({}, { status: 202 }),
    });

    await redeliverAppWebhookDelivery(octokit, { id });

    expect(github.routes).toStrictEqual([route]);
    expect(github.requests[0]?.headers.get("authorization")).toMatch(
      /^bearer [\w-]+\.[\w-]+\.[\w-]+$/u
    );
  });

  it("does not repeat a request that failed", async () => {
    const { github, octokit } = connect({
      [route]: dynamic(() =>
        Response.json({ message: "Bad Gateway" }, { status: 502 })
      ),
    });

    await expect(
      redeliverAppWebhookDelivery(octokit, { id })
    ).rejects.toMatchObject({ status: 502 });
    expect(github.routes).toStrictEqual([route]);
  });
});
