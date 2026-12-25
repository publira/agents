import { createHmac } from "node:crypto";

import { createGitHubClient } from "@publira/github";
import type { GitHubApp } from "@publira/github";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import type { Log } from "#runtime/log.ts";

import {
  combineWebhookHandlers,
  defineWebhookHandler,
  receiveWebhook,
  WebhookPayloadError,
} from "./receive-webhook.ts";
import type {
  ReceiveWebhookOptions,
  WebhookHandler,
  WebhookStep,
} from "./receive-webhook.ts";

const webhookSecret = "test-secret";

// The handlers under test never call GitHub.
const app: GitHubApp = {
  getBotLogin: () => Promise.reject(new Error("unused")),
  getInstallationOctokit: () => Promise.reject(new Error("unused")),
  getRepositoryOctokit: () => Promise.reject(new Error("unused")),
  octokit: createGitHubClient(),
};

const payload = {
  action: "opened",
  installation: { id: 42 },
  pull_request: { body: "Private details", number: 7 },
  repository: { full_name: "publira/agents" },
};

const webhookRequest = ({
  event = "pull_request",
  body = JSON.stringify(payload),
  secret = webhookSecret,
} = {}) =>
  new Request("https://bot.example/github/webhooks", {
    body,
    headers: {
      "content-type": "application/json",
      "x-github-delivery": "delivery-1",
      "x-github-event": event,
      "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
    },
    method: "POST",
  });

const setup = (handlers: Record<string, WebhookHandler> = {}) => {
  const tasks: Promise<unknown>[] = [];
  const log = vi.fn<Log>();

  return {
    log,
    // Every line the request logged, as written.
    logged: () => JSON.stringify(log.mock.calls),
    options: {
      app,
      handlers,
      log,
      webhookSecret,
      waitUntil: (task: Promise<unknown>) => {
        tasks.push(task);
      },
    },
    settle: () => Promise.all(tasks),
  };
};

describe(receiveWebhook, () => {
  it("runs the event's handler after answering", async () => {
    const handler = vi.fn<WebhookHandler>(() => Promise.resolve());
    const { log, options, settle } = setup({ pull_request: handler });

    const response = await receiveWebhook(webhookRequest(), options);

    expect(response.status).toBe(202);

    await settle();

    expect(handler).toHaveBeenCalledWith(
      { id: "delivery-1", name: "pull_request", payload },
      { app, log: expect.any(Function) }
    );
    expect(log).toHaveBeenLastCalledWith("info", "Webhook handled", {
      action: "opened",
      delivery: "delivery-1",
      event: "pull_request",
      installation: 42,
      repository: "publira/agents",
    });

    // The handler's lines name the delivery.
    handler.mock.calls[0]?.[1].log("info", "line", { pullRequest: 31 });

    expect(log).toHaveBeenCalledWith("info", "line", {
      delivery: "delivery-1",
      event: "pull_request",
      pullRequest: 31,
    });
  });

  it("acknowledges an event without a handler", async () => {
    const { log, options } = setup();

    const response = await receiveWebhook(
      webhookRequest({ event: "ping" }),
      options
    );

    expect(response.status).toBe(204);
    expect(log).toHaveBeenCalledWith(
      "info",
      "Webhook ignored: no handler for the event",
      expect.objectContaining({ delivery: "delivery-1", event: "ping" })
    );
  });

  it("does not take an event name for an inherited property", async () => {
    const { options } = setup();

    const response = await receiveWebhook(
      webhookRequest({ event: "toString" }),
      options
    );

    expect(response.status).toBe(204);
  });

  it("rejects a request signed with another secret", async () => {
    const handler = vi.fn<WebhookHandler>(() => Promise.resolve());
    const { options } = setup({ pull_request: handler });

    const response = await receiveWebhook(
      webhookRequest({ secret: "other-secret" }),
      options
    );

    expect(response.status).toBe(401);
    expect(handler).not.toHaveBeenCalled();
  });

  it("refuses every request when the App is not configured", async () => {
    const { options } = setup();

    const response = await receiveWebhook(webhookRequest(), {
      ...options,
      webhookSecret: undefined,
    });

    expect(response.status).toBe(503);
  });

  it("logs a failed handler without the payload", async () => {
    const { logged, log, options, settle } = setup({
      pull_request: () => Promise.reject(new Error("Not Found")),
    });

    await receiveWebhook(webhookRequest(), options);
    await settle();

    expect(log).toHaveBeenLastCalledWith(
      "error",
      "Webhook handler failed",
      expect.objectContaining({ delivery: "delivery-1", error: "Not Found" })
    );
    expect(logged()).not.toContain("Private details");
    expect(logged()).not.toContain(webhookSecret);
  });
});

const pullRequestEvent = z.object({
  action: z.string(),
  pull_request: z.object({ number: z.number() }),
});

// What `pullRequestEvent` reads of `payload`.
const selected = { action: "opened", pull_request: { number: 7 } };

/** A workflow whose handlers do nothing, and whose start is recorded. */
const workflowOf = (handlers?: Record<string, z.ZodType>) => {
  const start = vi.fn<(steps: readonly WebhookStep[]) => Promise<string>>(() =>
    Promise.resolve("run-1")
  );

  const workflow: NonNullable<ReceiveWebhookOptions["workflow"]> = {
    handlers: Object.fromEntries(
      Object.entries(handlers ?? { label: pullRequestEvent }).map(
        ([name, schema]) => [
          name,
          {
            pull_request: defineWebhookHandler(schema, () => Promise.resolve()),
          },
        ]
      )
    ),
    start,
  };

  return { start, workflow };
};

describe("a delivery's workflow", () => {
  it("is started before the answer, with what each handler reads", async () => {
    const { start, workflow } = workflowOf({
      label: pullRequestEvent,
      review: z.object({ installation: z.object({ id: z.number() }) }),
    });

    const { log, logged, options } = setup();

    const response = await receiveWebhook(webhookRequest(), {
      ...options,
      workflow,
    });

    expect(response.status).toBe(202);
    expect(start).toHaveBeenCalledExactlyOnceWith([
      {
        delivery: {
          id: "delivery-1",
          name: "pull_request",
          payload: selected,
        },
        handler: "label",
      },
      {
        delivery: {
          id: "delivery-1",
          name: "pull_request",
          payload: { installation: { id: 42 } },
        },
        handler: "review",
      },
    ]);
    expect(log).toHaveBeenLastCalledWith("info", "Webhook workflow started", {
      action: "opened",
      delivery: "delivery-1",
      event: "pull_request",
      handlers: ["label", "review"],
      installation: 42,
      repository: "publira/agents",
      workflowRun: "run-1",
    });
    expect(JSON.stringify(start.mock.calls)).not.toContain("Private details");
    expect(logged()).not.toContain("Private details");
  });

  it("answers with an error when it cannot be started, and runs nothing", async () => {
    const { start, workflow } = workflowOf();
    start.mockRejectedValue(new Error("Queue unavailable"));

    const handler = vi.fn<WebhookHandler>(() => Promise.resolve());
    const { log, options, settle } = setup({ pull_request: handler });

    const response = await receiveWebhook(webhookRequest(), {
      ...options,
      workflow,
    });

    await settle();

    expect(response.status).toBe(500);
    expect(handler).not.toHaveBeenCalled();
    expect(log).toHaveBeenLastCalledWith(
      "error",
      "Webhook workflow failed to start",
      expect.objectContaining({
        delivery: "delivery-1",
        error: "Queue unavailable",
      })
    );
  });

  it("leaves out a handler that cannot read the payload", async () => {
    const { start, workflow } = workflowOf({
      label: pullRequestEvent,
      review: z.object({ pull_request: z.object({ number: z.string() }) }),
    });

    const { log, options } = setup();

    const response = await receiveWebhook(webhookRequest(), {
      ...options,
      workflow,
    });

    expect(response.status).toBe(202);
    expect(start).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({ handler: "label" }),
    ]);
    expect(log).toHaveBeenCalledWith("error", "Webhook handler failed", {
      action: "opened",
      delivery: "delivery-1",
      error: expect.stringContaining("pull_request.number"),
      event: "pull_request",
      handler: "review",
      installation: 42,
      repository: "publira/agents",
    });
  });

  it("is not started when no handler can read the payload", async () => {
    const { start, workflow } = workflowOf({
      review: z.object({ pull_request: z.object({ number: z.string() }) }),
    });

    const { options } = setup();

    const response = await receiveWebhook(webhookRequest(), {
      ...options,
      workflow,
    });

    expect(response.status).toBe(202);
    expect(start).not.toHaveBeenCalled();
  });

  it("is started beside the handler that runs after the answer", async () => {
    const { start, workflow } = workflowOf();
    const handler = vi.fn<WebhookHandler>(() => Promise.resolve());
    const { options, settle } = setup({ pull_request: handler });

    const response = await receiveWebhook(webhookRequest(), {
      ...options,
      workflow,
    });

    await settle();

    expect(response.status).toBe(202);
    expect(start).toHaveBeenCalledOnce();
    expect(handler).toHaveBeenCalledOnce();
  });

  it("is not started for an event without a handler in it", async () => {
    const { start, workflow } = workflowOf();
    const { options } = setup();

    await expect(
      receiveWebhook(webhookRequest({ event: "ping" }), {
        ...options,
        workflow,
      })
    ).resolves.toHaveProperty("status", 204);
    await expect(
      receiveWebhook(webhookRequest({ event: "toString" }), {
        ...options,
        workflow,
      })
    ).resolves.toHaveProperty("status", 204);
    expect(start).not.toHaveBeenCalled();
  });
});

describe(defineWebhookHandler, () => {
  const context = { app, log: vi.fn<Log>() };
  const delivery = { id: "delivery-1", name: "pull_request", payload };

  it("hands the handler what it reads of the payload", async () => {
    const handle = vi.fn<() => Promise<void>>(() => Promise.resolve());
    const handler = defineWebhookHandler(pullRequestEvent, handle);

    await handler(delivery, context);

    expect(handle).toHaveBeenCalledExactlyOnceWith(selected, context);
  });

  it("selects what the handler reads, which the handler takes as well", async () => {
    const handle = vi.fn<() => Promise<void>>(() => Promise.resolve());

    const handler = defineWebhookHandler(
      z.object({
        action: z.string(),
        // A date, which the workflow keeps as one.
        opened_at: z.coerce.date(),
        status: z
          .string()
          .nullish()
          .transform((value) => value ?? null),
      }),
      handle
    );

    const first = handler.select({
      ...delivery,
      payload: { ...payload, opened_at: "2026-12-25T00:00:00Z" },
    });

    expect(first).toStrictEqual({
      id: "delivery-1",
      name: "pull_request",
      payload: {
        action: "opened",
        opened_at: new Date("2026-12-25T00:00:00Z"),
        status: null,
      },
    });
    expect(handler.select(first)).toStrictEqual(first);

    await handler(first, context);

    expect(handle).toHaveBeenCalledExactlyOnceWith(first.payload, context);
  });

  it("refuses a payload that lacks what the handler reads, without its values", async () => {
    const handle = vi.fn<() => Promise<void>>(() => Promise.resolve());
    const handler = defineWebhookHandler(pullRequestEvent, handle);

    const broken = {
      ...delivery,
      payload: {
        action: "opened",
        pull_request: { number: "Private details" },
      },
    };

    expect(() => handler.select(broken)).toThrow(WebhookPayloadError);
    await expect(handler(broken, context)).rejects.toThrow(
      /^The payload does not parse: pull_request\.number /u
    );
    await expect(handler(broken, context)).rejects.not.toThrow(
      "Private details"
    );
    expect(handle).not.toHaveBeenCalled();
  });
});

describe(combineWebhookHandlers, () => {
  const delivery = { id: "delivery-1", name: "pull_request", payload };
  const context = { app, log: vi.fn<Log>() };

  it("runs every handler of an event", async () => {
    const first = vi.fn<WebhookHandler>(() => Promise.resolve());
    const second = vi.fn<WebhookHandler>(() => Promise.resolve());
    const other = vi.fn<WebhookHandler>(() => Promise.resolve());

    const handlers = combineWebhookHandlers(
      { pull_request: first },
      { issues: other, pull_request: second }
    );

    expect(Object.keys(handlers)).toStrictEqual(["pull_request", "issues"]);

    await handlers.pull_request?.(delivery, context);

    expect(first).toHaveBeenCalledWith(delivery, context);
    expect(second).toHaveBeenCalledWith(delivery, context);
    expect(other).not.toHaveBeenCalled();
  });

  it("runs the other handlers when one fails, then passes the failure on", async () => {
    const failure = new Error("Not Found");
    const second = vi.fn<WebhookHandler>(() => Promise.resolve());

    const handlers = combineWebhookHandlers(
      { pull_request: () => Promise.reject(failure) },
      { pull_request: second }
    );

    await expect(handlers.pull_request?.(delivery, context)).rejects.toBe(
      failure
    );
    expect(second).toHaveBeenCalledWith(delivery, context);
  });
});
