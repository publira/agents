import { createGitHubClient } from "@publira/github";
import type { GitHubApp } from "@publira/github";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import type { Log } from "#runtime/log.ts";

import { defineWebhookHandler } from "./receive-webhook.ts";
import type { WebhookContext } from "./receive-webhook.ts";
import { runWebhookStep } from "./run-webhook-step.ts";

// The handlers under test never call GitHub.
const app: GitHubApp = {
  getBotLogin: () => Promise.reject(new Error("unused")),
  getInstallationOctokit: () => Promise.reject(new Error("unused")),
  getRepositoryOctokit: () => Promise.reject(new Error("unused")),
  octokit: createGitHubClient(),
};

const NOW = Date.parse("2026-01-01T00:00:00Z");

const pullRequestEvent = z.object({
  pull_request: z.object({ number: z.number() }),
});

const step = {
  delivery: {
    id: "delivery-1",
    name: "pull_request",
    payload: { pull_request: { number: 7 } },
  },
  handler: "review-size-labels",
};

/** The fields every line of the step carries. */
const fields = (attempt: number) => ({
  attempt,
  delivery: "delivery-1",
  event: "pull_request",
  handler: "review-size-labels",
});

/** A thrown error, as Octokit throws one for a failed request. */
const failedRequest = (
  message: string,
  status: number,
  headers: Record<string, string> = {}
) => Object.assign(new Error(message), { response: { headers }, status });

type Handle = (
  payload: z.infer<typeof pullRequestEvent>,
  context: WebhookContext
) => Promise<void>;

const setup = (handle: Handle = () => Promise.resolve()) => {
  const handled = vi.fn<Handle>(handle);
  const log = vi.fn<Log>();

  return {
    handled,
    log,
    // Every line the step logged, as written.
    logged: () => JSON.stringify(log.mock.calls),
    options: {
      attempt: 1,
      handlers: {
        "review-size-labels": {
          pull_request: defineWebhookHandler(pullRequestEvent, handled),
        },
      },
      maxAttempts: 4,
      now: () => NOW,
      app,
      log,
      step,
    },
  };
};

describe(runWebhookStep, () => {
  it("runs the handler on the delivery as it reads it", async () => {
    const { handled, log, options } = setup();

    await expect(runWebhookStep(options)).resolves.toStrictEqual({
      status: "handled",
    });

    expect(handled).toHaveBeenCalledExactlyOnceWith(
      { pull_request: { number: 7 } },
      { app, log: expect.any(Function) }
    );
    expect(log).toHaveBeenCalledExactlyOnceWith(
      "info",
      "Webhook handled",
      fields(1)
    );

    // The handler's lines name the delivery and the attempt.
    handled.mock.calls[0]?.[1].log("info", "line", { pullRequest: 7 });

    expect(log).toHaveBeenLastCalledWith("info", "line", {
      ...fields(1),
      pullRequest: 7,
    });
  });

  it.each([
    [1, 60],
    [2, 120],
    [3, 240],
  ])(
    "has attempt %i that failed tried again after %i seconds",
    async (attempt, seconds) => {
      const { log, options } = setup(() =>
        Promise.reject(failedRequest("Bad Gateway", 502))
      );

      await expect(
        runWebhookStep({ ...options, attempt })
      ).resolves.toStrictEqual({
        error: "Bad Gateway",
        status: "retry",
        waitMs: seconds * 1000,
      });

      expect(log).toHaveBeenCalledExactlyOnceWith(
        "warn",
        "Webhook handler failed; it is tried again",
        {
          ...fields(attempt),
          error: "Bad Gateway",
          maxAttempts: 4,
          retryInSeconds: seconds,
          status: 502,
        }
      );
    }
  );

  it("waits as long as GitHub asks after a rate limit", async () => {
    const { options } = setup(() =>
      Promise.reject(
        failedRequest("API rate limit exceeded", 403, {
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(NOW / 1000 + 1800),
        })
      )
    );

    await expect(runWebhookStep(options)).resolves.toMatchObject({
      status: "retry",
      waitMs: 1_800_000,
    });
  });

  it("waits no less than its own delay when GitHub says soon", async () => {
    const { options } = setup(() =>
      Promise.reject(
        failedRequest("Too Many Requests", 429, { "retry-after": "1" })
      )
    );

    await expect(runWebhookStep(options)).resolves.toMatchObject({
      status: "retry",
      waitMs: 60_000,
    });
  });

  it("waits no longer than an hour", async () => {
    const { options } = setup(() =>
      Promise.reject(
        failedRequest("Too Many Requests", 429, { "retry-after": "86400" })
      )
    );

    await expect(runWebhookStep(options)).resolves.toMatchObject({
      status: "retry",
      waitMs: 3_600_000,
    });
  });

  it("tries a failure that is not a request's again", async () => {
    const { options } = setup(() => Promise.reject(new Error("Timed out")));

    await expect(runWebhookStep(options)).resolves.toStrictEqual({
      error: "Timed out",
      status: "retry",
      waitMs: 60_000,
    });
  });

  it("gives up after the last attempt, with an error in the log", async () => {
    const { log, options } = setup(() =>
      Promise.reject(failedRequest("Bad Gateway", 502))
    );

    await expect(
      runWebhookStep({ ...options, attempt: 4 })
    ).resolves.toStrictEqual({ error: "Bad Gateway", status: "abandoned" });

    expect(log).toHaveBeenCalledExactlyOnceWith(
      "error",
      "Webhook handler failed",
      { ...fields(4), error: "Bad Gateway", maxAttempts: 4, status: 502 }
    );
  });

  it("does not try a payload again that the handler cannot read", async () => {
    const { handled, log, logged, options } = setup();

    await expect(
      runWebhookStep({
        ...options,
        step: {
          ...step,
          delivery: {
            ...step.delivery,
            payload: { pull_request: { number: "Private details" } },
          },
        },
      })
    ).resolves.toMatchObject({ status: "abandoned" });

    expect(handled).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledExactlyOnceWith(
      "error",
      "Webhook handler failed",
      expect.objectContaining({
        ...fields(1),
        error: expect.stringContaining("pull_request.number"),
      })
    );
    expect(logged()).not.toContain("Private details");
  });

  it.each([
    ["set", { ...step, handler: "toString" }],
    ["event", { ...step, delivery: { ...step.delivery, name: "toString" } }],
  ])(
    "does not take an inherited property for a handler's %s",
    async (_, unknownStep) => {
      const { handled, options } = setup();

      await expect(
        runWebhookStep({ ...options, step: unknownStep })
      ).resolves.toStrictEqual({
        error: "The handler does not exist",
        status: "abandoned",
      });

      expect(handled).not.toHaveBeenCalled();
    }
  );

  it("gives up when the App is not configured", async () => {
    const { handled, log, options } = setup();

    await expect(
      runWebhookStep({ ...options, app: undefined })
    ).resolves.toStrictEqual({
      error: "The GitHub App is not configured",
      status: "abandoned",
    });

    expect(handled).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledExactlyOnceWith(
      "error",
      "Webhook handler failed",
      {
        ...fields(1),
        error: "The GitHub App is not configured",
        maxAttempts: 4,
      }
    );
  });
});
