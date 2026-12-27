import { createGitHubApp, createGitHubClient } from "@publira/github";
import type { GitHubApp } from "@publira/github";
import { describe, expect, it, vi } from "vitest";

import type { Log } from "#runtime/log.ts";
import type { SessionSandbox } from "#sandbox/session.ts";

import type { commentOnRegenerationFailure } from "./comment-on-regeneration-failure.ts";
import type { evaluateRenovateUpdate } from "./evaluate-renovate-update.ts";
import type {
  regenerateGeneratedOutput,
  RegenerateGeneratedOutputResult,
} from "./regenerate-generated-output.ts";
import { regenerateAndEvaluate } from "./regeneration-session.ts";

const BOT = "chachamaru-bot[bot]";

const target = {
  branch: "renovate/buf",
  headSha: "head",
  installationId: 1,
  owner: "publira",
  private: false,
  pullNumber: 31,
  repo: "agents",
  targets: [],
};

const settings = { dryRun: false, renovateAutoMerge: true };

const committed = {
  commitSha: "regenerated",
  ignoredPaths: [],
  paths: ["gen/api.pb.go"],
  status: "committed" as const,
  target: "codegen",
};

const evaluated = (
  ...targets: Extract<
    RegenerateGeneratedOutputResult,
    { status: "evaluated" }
  >["targets"]
) =>
  Promise.resolve({ headSha: "head", status: "evaluated" as const, targets });

const setup = (job: typeof regenerateGeneratedOutput) => {
  const octokit = createGitHubClient();
  const log = vi.fn<Log>();
  const regenerate = vi.fn<typeof regenerateGeneratedOutput>(job);

  const comment = vi.fn<typeof commentOnRegenerationFailure>(() =>
    Promise.resolve({
      reason: "no comment tells of a failure",
      status: "left",
    })
  );

  const evaluate = vi.fn<typeof evaluateRenovateUpdate>(() =>
    Promise.resolve()
  );

  const app: GitHubApp = {
    ...createGitHubApp({ appId: "1", privateKey: "unused" }),
    getBotLogin: () => Promise.resolve(BOT),
    getInstallationOctokit: () => Promise.resolve(octokit),
  };

  const sandbox: SessionSandbox = {
    denyNetwork: () => Promise.reject(new Error("unused")),
    run: () => Promise.reject(new Error("unused")),
    worktree: "/workspace",
  };

  return {
    comment,
    evaluate,
    log,
    octokit,
    regenerate,
    sandbox,
    run: (
      overrides: Partial<Parameters<typeof regenerateAndEvaluate>[1]> = {}
    ) =>
      regenerateAndEvaluate(target, {
        app,
        jobs: { comment, evaluate, regenerate },
        log,
        openSandbox: () => Promise.resolve(sandbox),
        settings,
        ...overrides,
      }),
  };
};

describe(regenerateAndEvaluate, () => {
  it("evaluates the rest of a pull request whose output is current", async () => {
    const { evaluate, log, octokit, regenerate, run, sandbox } = setup(() =>
      evaluated({ ignoredPaths: [], status: "unchanged", target: "codegen" })
    );

    await run();

    expect(regenerate).toHaveBeenCalledExactlyOnceWith(sandbox, target, {
      createReadToken: expect.any(Function),
      dryRun: false,
      octokit,
    });
    expect(log).toHaveBeenCalledWith(
      "info",
      "Generated output regeneration evaluated",
      expect.objectContaining({
        evaluationDeferred: false,
        installation: 1,
        job: "regenerate-generated-output",
        modelInvoked: false,
        pullRequest: 31,
        status: "unchanged",
      })
    );
    // The evaluation neither regenerates again nor waits for this session,
    // and decides on no other head.
    expect(evaluate).toHaveBeenCalledExactlyOnceWith({
      installationId: 1,
      log: expect.any(Function),
      owner: "publira",
      pullNumber: 31,
      repo: "agents",
      regeneration: { settledHead: "head" },
      reviewer: BOT,
      octokit,
      settings,
    });
  });

  it.each([
    committed,
    {
      ignoredPaths: [],
      paths: ["gen/api.pb.go"],
      status: "would-commit" as const,
      target: "codegen",
    },
    {
      ignoredPaths: [],
      paths: ["gen/api.pb.go"],
      status: "head-moved" as const,
      target: "codegen",
    },
  ])("leaves a head the regeneration $status to the push", async (result) => {
    const { evaluate, log, run } = setup(() => evaluated(result));

    await run();

    expect(log).toHaveBeenCalledWith(
      "info",
      "Generated output regeneration evaluated",
      expect.objectContaining({
        evaluationDeferred: true,
        paths: ["gen/api.pb.go"],
        status: result.status,
        target: "codegen",
      })
    );
    expect(evaluate).not.toHaveBeenCalled();
  });

  it("warns of a failed regeneration and still evaluates", async () => {
    const { evaluate, log, run } = setup(() =>
      evaluated({
        exitCode: 1,
        output: "buf: plugin not found",
        status: "failed",
        step: "command",
        target: "codegen",
      })
    );

    await run();

    expect(log).toHaveBeenCalledWith(
      "warn",
      "Generated output regeneration evaluated",
      expect.objectContaining({
        evaluationDeferred: false,
        output: "buf: plugin not found",
        step: "command",
        target: "codegen",
      })
    );
    expect(evaluate).toHaveBeenCalledOnce();
  });

  it("comments on the outcome before it evaluates the rest", async () => {
    const { comment, evaluate, log, octokit, run } = setup(() =>
      evaluated({ ignoredPaths: [], status: "unchanged", target: "codegen" })
    );

    await run();

    expect(comment).toHaveBeenCalledExactlyOnceWith({
      botLogin: BOT,
      dryRun: false,
      owner: "publira",
      pullNumber: 31,
      repo: "agents",
      result: await evaluated({
        ignoredPaths: [],
        status: "unchanged",
        target: "codegen",
      }),
      octokit,
    });
    expect(log).toHaveBeenLastCalledWith(
      "info",
      "Regeneration failure comment evaluated",
      expect.objectContaining({
        job: "regenerate-generated-output",
        reason: "no comment tells of a failure",
        status: "left",
      })
    );
    expect(comment).toHaveBeenCalledBefore(evaluate);
  });

  it("still evaluates when the comment failed", async () => {
    const { comment, evaluate, log, run } = setup(() =>
      evaluated({ ignoredPaths: [], status: "unchanged", target: "codegen" })
    );

    comment.mockRejectedValue(new Error("Server Error"));

    await run();

    expect(log).toHaveBeenLastCalledWith(
      "warn",
      "Regeneration failure comment not kept",
      expect.objectContaining({ error: "Server Error" })
    );
    expect(evaluate).toHaveBeenCalledOnce();
  });

  it("logs each target, and waits for the commit of one beside another's failure", async () => {
    const { evaluate, log, run } = setup(() =>
      evaluated(committed, {
        error: "The sandbox stopped",
        status: "error",
        target: "ios-packages",
      })
    );

    await run();

    expect(log).toHaveBeenCalledWith(
      "info",
      "Generated output regeneration evaluated",
      expect.objectContaining({
        commit: "regenerated",
        evaluationDeferred: true,
        target: "codegen",
      })
    );
    expect(log).toHaveBeenCalledWith(
      "error",
      "Generated output regeneration failed",
      expect.objectContaining({
        error: "The sandbox stopped",
        evaluationDeferred: true,
        target: "ios-packages",
      })
    );
    expect(evaluate).not.toHaveBeenCalled();
  });

  it("still evaluates when the sandbox did not open", async () => {
    const { evaluate, log, run } = setup(() => evaluated());

    await run({
      openSandbox: () => Promise.reject(new Error("Sandbox quota exceeded")),
    });

    expect(log).toHaveBeenCalledExactlyOnceWith(
      "error",
      "Generated output regeneration failed",
      expect.objectContaining({ error: "Sandbox quota exceeded" })
    );
    expect(evaluate).toHaveBeenCalledOnce();
  });

  it("logs that the App is not configured", async () => {
    const { evaluate, log, run } = setup(() => evaluated());

    await run({ app: undefined });

    expect(log).toHaveBeenCalledExactlyOnceWith(
      "error",
      "Generated output regeneration failed",
      expect.objectContaining({ error: "The GitHub App is not configured" })
    );
    expect(evaluate).not.toHaveBeenCalled();
  });
});
