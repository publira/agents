import { createGitHubClient } from "@publira/github";
import type { GitHubApp, WebhookDelivery } from "@publira/github";
import { describe, expect, it, vi } from "vitest";

import type {
  evaluateRenovateUpdate,
  evaluateRenovateUpdatesEverywhere,
  startLintFixAndLog,
} from "#jobs/evaluate-renovate-update.ts";
import type { StartLintFix } from "#jobs/lint-fix-session.ts";
import type { Log } from "#runtime/log.ts";
import type { SandboxRunner } from "#sandbox/runner.ts";

import { createRenovateUpdateHandlers } from "./renovate-updates.ts";
import type { RenovateUpdateHandlerOptions } from "./renovate-updates.ts";

const BOT = "chachamaru-bot[bot]";

type Json =
  | boolean
  | number
  | string
  | null
  | readonly Json[]
  | { readonly [key: string]: Json | undefined };

// Answers the commit's pull requests for the status handler.
const octokit = createGitHubClient({
  fetch: (input) =>
    Promise.resolve(
      Response.json(
        new URL(String(input)).pathname ===
          "/repos/publira/agents/commits/head/pulls"
          ? [
              { number: 31, state: "open", user: { login: "renovate[bot]" } },
              { number: 30, state: "closed", user: { login: "renovate[bot]" } },
              { number: 29, state: "open", user: { login: "ykzts" } },
            ]
          : []
      )
    ),
});

const app: GitHubApp = {
  getBotLogin: () => Promise.resolve(BOT),
  getInstallationOctokit: () => Promise.resolve(octokit),
  getRepositoryOctokit: () => Promise.reject(new Error("unused")),
  octokit: createGitHubClient(),
};

// When the delivery's function is stopped.
const DEADLINE = Date.UTC(2026, 11, 13);

const sandbox: SandboxRunner = () =>
  Promise.reject(new Error("The handler does not run it itself"));

const setup = ({ autoMerge = false } = {}) => {
  const evaluate = vi.fn<typeof evaluateRenovateUpdate>(() =>
    Promise.resolve()
  );

  const evaluateEverywhere = vi.fn<typeof evaluateRenovateUpdatesEverywhere>(
    () => Promise.resolve()
  );

  const fixLint = vi.fn<typeof startLintFixAndLog>(() => Promise.resolve());

  const createSandbox = vi.fn<RenovateUpdateHandlerOptions["createSandbox"]>(
    () => sandbox
  );

  const startLintFix = vi.fn<StartLintFix>();

  return {
    createSandbox,
    evaluate,
    evaluateEverywhere,
    fixLint,
    startLintFix,
    context: { app, deadline: DEADLINE, log: vi.fn<Log>() },
    /** The pull requests evaluated one by one. */
    evaluated: () => evaluate.mock.calls.map(([options]) => options.pullNumber),
    /** The pull requests whose lint fix was started. */
    fixed: () => fixLint.mock.calls.map(([options]) => options.pullNumber),
    handlers: createRenovateUpdateHandlers({
      readSettings: () => ({
        dryRun: false,
        renovateAutoMerge: autoMerge,
      }),
      createSandbox,
      evaluate,
      evaluateEverywhere,
      fixLint,
      startLintFix,
    }),
  };
};

const delivery = (
  name: string,
  payload: Readonly<Record<string, Json>>
): WebhookDelivery => ({
  id: "delivery-1",
  payload: {
    installation: { id: 42 },
    repository: { name: "agents", owner: { login: "publira" } },
    ...payload,
  },
  name,
});

const pullRequest = (fields: Readonly<Record<string, Json>> = {}) => ({
  head: { ref: "renovate/turbo-monorepo" },
  merged: false,
  number: 31,
  user: { login: "renovate[bot]" },
  ...fields,
});

const checkSuite = (fields: Readonly<Record<string, Json>> = {}) => ({
  conclusion: "success",
  head_branch: "renovate/turbo-monorepo",
  pull_requests: [{ number: 31 }],
  ...fields,
});

const status = (fields: Readonly<Record<string, Json>> = {}) =>
  delivery("status", {
    branches: [{ name: "renovate/turbo-monorepo" }],
    sha: "head",
    state: "success",
    ...fields,
  });

describe("pull_request", () => {
  it("evaluates a Renovate pull request that changed", async () => {
    const { context, evaluate, evaluated, handlers } = setup({
      autoMerge: true,
    });

    await handlers.pull_request(
      delivery("pull_request", {
        action: "synchronize",
        pull_request: pullRequest(),
      }),
      context
    );

    expect(evaluated()).toStrictEqual([31]);

    const [options] = evaluate.mock.calls[0] ?? [];

    expect(options).toMatchObject({
      owner: "publira",
      repo: "agents",
      reviewer: BOT,
      settings: { renovateAutoMerge: true },
    });

    options?.log("info", "line");

    expect(context.log).toHaveBeenCalledWith("info", "line", {
      installation: 42,
    });
  });

  it.each(["opened", "reopened", "synchronize"])(
    "regenerates the generated output of a pull request %s",
    async (action) => {
      const { context, evaluate, handlers } = setup();

      await handlers.pull_request(
        delivery("pull_request", { action, pull_request: pullRequest() }),
        context
      );

      expect(evaluate.mock.calls[0]?.[0].regeneration).toStrictEqual({
        createReadToken: expect.any(Function),
        sandbox,
      });
    }
  );

  it.each(["edited", "ready_for_review"])(
    "leaves the generated output of a pull request %s as it is",
    async (action) => {
      const { context, evaluate, evaluated, handlers } = setup();

      await handlers.pull_request(
        delivery("pull_request", { action, pull_request: pullRequest() }),
        context
      );

      expect(evaluated()).toStrictEqual([31]);
      expect(evaluate.mock.calls[0]?.[0].regeneration).toBeUndefined();
    }
  );

  it("evaluates the open pull requests from the branch of a merged one", async () => {
    const { context, evaluateEverywhere, evaluated, handlers } = setup();

    await handlers.pull_request(
      delivery("pull_request", {
        action: "closed",
        pull_request: pullRequest({ merged: true }),
      }),
      context
    );

    expect(evaluateEverywhere).toHaveBeenCalledWith(
      expect.objectContaining({
        headRef: "renovate/turbo-monorepo",
        settings: expect.objectContaining({ renovateAutoMerge: false }),
      })
    );
    expect(evaluated()).toStrictEqual([]);
  });

  it("ignores a pull request someone else opened", async () => {
    const { context, evaluated, handlers } = setup();

    await handlers.pull_request(
      delivery("pull_request", {
        action: "opened",
        pull_request: pullRequest({ user: { login: "ykzts" } }),
      }),
      context
    );

    expect(evaluated()).toStrictEqual([]);
  });

  it("ignores a pull request closed without merging", async () => {
    const { context, evaluateEverywhere, evaluated, handlers } = setup();

    await handlers.pull_request(
      delivery("pull_request", {
        action: "closed",
        pull_request: pullRequest(),
      }),
      context
    );

    expect(evaluated()).toStrictEqual([]);
    expect(evaluateEverywhere).not.toHaveBeenCalled();
  });
});

describe("check_suite", () => {
  it("evaluates the pull requests of a suite that passed", async () => {
    const { context, evaluate, evaluated, handlers } = setup();

    await handlers.check_suite(
      delivery("check_suite", {
        action: "completed",
        check_suite: checkSuite(),
      }),
      context
    );

    expect(evaluated()).toStrictEqual([31]);
    expect(evaluate.mock.calls[0]?.[0].regeneration).toBeUndefined();
  });

  it.each(["failure", "timed_out"])(
    "starts the lint fix of the pull requests of a suite that ended in %s",
    async (conclusion) => {
      const {
        context,
        createSandbox,
        evaluated,
        fixLint,
        fixed,
        handlers,
        startLintFix,
      } = setup();

      await handlers.check_suite(
        delivery("check_suite", {
          action: "completed",
          check_suite: checkSuite({ conclusion }),
        }),
        context
      );

      expect(fixed()).toStrictEqual([31]);
      expect(evaluated()).toStrictEqual([]);

      const [options] = fixLint.mock.calls[0] ?? [];

      expect(options).toMatchObject({
        dryRun: false,
        installationId: 42,
        owner: "publira",
        repo: "agents",
        reviewer: BOT,
        start: startLintFix,
      });
      // Its session has a sandbox of its own.
      expect(createSandbox).not.toHaveBeenCalled();

      options?.log("info", "line");

      expect(context.log).toHaveBeenCalledWith("info", "line", {
        installation: 42,
      });
    }
  );

  it.each([
    ["an unfinished suite", "requested", { conclusion: null }],
    ["another branch", "completed", { head_branch: "main" }],
  ])("ignores %s", async (_, action, fields) => {
    const { context, evaluated, fixed, handlers } = setup();

    await handlers.check_suite(
      delivery("check_suite", { action, check_suite: checkSuite(fields) }),
      context
    );

    expect(evaluated()).toStrictEqual([]);
    expect(fixed()).toStrictEqual([]);
  });
});

describe("status", () => {
  it("evaluates the open Renovate pull requests of the commit", async () => {
    const { context, evaluated, handlers } = setup();

    await handlers.status(status(), context);

    expect(evaluated()).toStrictEqual([31]);
  });

  it.each(["error", "failure"])(
    "applies the lint fixes to the open Renovate pull requests of a commit whose status ended in %s",
    async (state) => {
      const { context, evaluated, fixed, handlers } = setup();

      await handlers.status(status({ state }), context);

      expect(fixed()).toStrictEqual([31]);
      expect(evaluated()).toStrictEqual([]);
    }
  );

  it.each([
    ["a pending status", { state: "pending" }],
    ["another branch", { branches: [{ name: "main" }] }],
    [
      "a failed status of another branch",
      { branches: [{ name: "main" }], state: "failure" },
    ],
  ])("ignores %s", async (_, fields) => {
    const { context, evaluated, fixed, handlers } = setup();

    await handlers.status(status(fields), context);

    expect(evaluated()).toStrictEqual([]);
    expect(fixed()).toStrictEqual([]);
  });
});
