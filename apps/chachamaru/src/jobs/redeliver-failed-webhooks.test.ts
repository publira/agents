import { createGitHubClient } from "@publira/github";
import { describe, expect, it, vi } from "vitest";

import type { Log } from "#runtime/log.ts";

import { redeliverFailedWebhooks } from "./redeliver-failed-webhooks.ts";

const NOW = new Date("2026-12-25T10:45:00Z");

interface FakeDelivery {
  id: number;
  guid: string;
  at: string;
  statusCode: number;
  redelivery?: boolean;
}

// Answers the App's deliveries, the newest first, and records the
// redeliveries it is asked for. Those of `refused` fail.
const fakeGitHub = (
  deliveries: readonly FakeDelivery[],
  {
    listStatus = 200,
    refused = [],
  }: { listStatus?: number; refused?: readonly number[] } = {}
) => {
  const requested: number[] = [];

  const fetchImpl = vi.fn<typeof fetch>((input, init) => {
    const { pathname } = new URL(String(input));
    const method = init?.method ?? "GET";

    if (method === "GET" && pathname === "/app/hook/deliveries") {
      return Promise.resolve(
        listStatus === 200
          ? Response.json(
              deliveries.map(({ id, guid, at, statusCode, redelivery }) => ({
                action: "closed",
                delivered_at: `2026-12-25T${at}:00Z`,
                event: "issues",
                redelivery: redelivery ?? false,
                status_code: statusCode,
                guid,
                id,
              }))
            )
          : Response.json({ message: "Forbidden" }, { status: listStatus })
      );
    }

    const id = Number(
      /^\/app\/hook\/deliveries\/(?<id>\d+)\/attempts$/u.exec(pathname)?.groups
        ?.id
    );

    if (method !== "POST" || Number.isNaN(id)) {
      return Promise.resolve(
        Response.json({ message: "Not Found" }, { status: 404 })
      );
    }

    requested.push(id);

    return Promise.resolve(
      refused.includes(id)
        ? Response.json({ message: "Validation Failed" }, { status: 422 })
        : Response.json({}, { status: 202 })
    );
  });

  return { octokit: createGitHubClient({ fetch: fetchImpl }), requested };
};

const run = async (
  github: ReturnType<typeof fakeGitHub>,
  { dryRun = false } = {}
) => {
  const log = vi.fn<Log>();

  await redeliverFailedWebhooks({
    now: NOW,
    octokit: github.octokit,
    dryRun,
    log,
  });

  return log.mock.calls.map(([level, message, fields]) => ({
    level,
    message,
    ...fields,
  }));
};

const DELIVERIES: readonly FakeDelivery[] = [
  { at: "10:00", guid: "once", id: 7, statusCode: 503 },
  { at: "09:45", guid: "spent", id: 6, redelivery: true, statusCode: 500 },
  { at: "09:45", guid: "recovered", id: 5, redelivery: true, statusCode: 202 },
  { at: "09:00", guid: "recovered", id: 4, statusCode: 504 },
  { at: "08:45", guid: "spent", id: 3, redelivery: true, statusCode: 500 },
  { at: "08:00", guid: "spent", id: 2, statusCode: 500 },
  { at: "07:00", guid: "too-old", id: 1, statusCode: 503 },
];

const line = {
  action: "closed",
  dryRun: false,
  event: "issues",
  job: "redeliver-failed-webhooks",
  level: "info",
  message: "Failed webhook delivery evaluated",
  modelInvoked: false,
};

const lastLine = {
  deliveries: 3,
  dryRun: false,
  failed: 0,
  gaveUp: 1,
  job: "redeliver-failed-webhooks",
  level: "info",
  message: "Webhook deliveries checked",
  modelInvoked: false,
  redelivered: 1,
  wouldRedeliver: 0,
};

describe(redeliverFailedWebhooks, () => {
  it("requests the deliveries again whose every attempt failed, up to the limit", async () => {
    const github = fakeGitHub(DELIVERIES);
    const lines = await run(github);

    expect(github.requested).toStrictEqual([7]);
    expect(lines).toStrictEqual([
      {
        ...line,
        attempts: 3,
        guid: "spent",
        status: "gave-up",
        statusCode: 500,
      },
      {
        ...line,
        attempts: 1,
        guid: "once",
        status: "redelivered",
        statusCode: 503,
      },
      lastLine,
    ]);
  });

  it("requests nothing in a dry run", async () => {
    const github = fakeGitHub(DELIVERIES);
    const lines = await run(github, { dryRun: true });

    expect(github.requested).toStrictEqual([]);
    expect(lines).toMatchObject([
      { dryRun: true, guid: "spent", status: "gave-up" },
      { dryRun: true, guid: "once", status: "would-redeliver" },
      { dryRun: true, gaveUp: 1, redelivered: 0, wouldRedeliver: 1 },
    ]);
  });

  it("requests nothing when no delivery failed", async () => {
    const github = fakeGitHub([
      { at: "10:00", guid: "a", id: 1, statusCode: 202 },
    ]);

    const lines = await run(github);

    expect(github.requested).toStrictEqual([]);
    expect(lines).toStrictEqual([
      { ...lastLine, deliveries: 1, gaveUp: 0, redelivered: 0 },
    ]);
  });

  it("goes on with the others when a request fails", async () => {
    const github = fakeGitHub(
      [
        { at: "10:10", guid: "b", id: 2, statusCode: 503 },
        { at: "10:00", guid: "a", id: 1, statusCode: 503 },
      ],
      { refused: [1] }
    );

    const lines = await run(github);

    expect(github.requested).toStrictEqual([1, 2]);
    expect(lines).toMatchObject([
      {
        error: expect.stringContaining("Validation Failed"),
        errorStatus: 422,
        guid: "a",
        level: "error",
        status: "failed",
      },
      { guid: "b", level: "info", status: "redelivered" },
      { failed: 1, redelivered: 1 },
    ]);
  });

  it("logs that the deliveries could not be read", async () => {
    const github = fakeGitHub([], { listStatus: 403 });
    const lines = await run(github);

    expect(github.requested).toStrictEqual([]);
    expect(lines).toStrictEqual([
      {
        dryRun: false,
        error: expect.stringContaining("Forbidden"),
        errorStatus: 403,
        job: "redeliver-failed-webhooks",
        level: "error",
        message: "Webhook deliveries could not be checked",
        modelInvoked: false,
      },
    ]);
  });
});
