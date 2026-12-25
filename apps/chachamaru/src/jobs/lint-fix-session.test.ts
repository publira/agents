import { createGitHubApp, createGitHubClient } from "@publira/github";
import type { GitHubApp } from "@publira/github";
import { describe, expect, it, vi } from "vitest";

import type { Log } from "#runtime/log.ts";
import type { SessionSandbox } from "#sandbox/session.ts";

import type { finishLintFix, prepareLintFix } from "./apply-lint-fixes.ts";
import type { askReleaseAgeExemption } from "./exempt-release-age-violations.ts";
import {
  finishLintFixAndLog,
  prepareLintFixAndLog,
} from "./lint-fix-session.ts";

const BOT = "chachamaru-bot[bot]";

const target = {
  askModel: true,
  branch: "renovate/oxc",
  headSha: "head",
  installationId: 1,
  owner: "publira",
  packageManager: "pnpm" as const,
  private: false,
  pullNumber: 31,
  repo: "agents",
};

const attempt = {
  fixed: { changes: [], checkPassed: false, output: "debugger statement\n" },
  prompt: "The check fails.",
  untracked: [],
};

const outcome = {
  model: "provider/model",
  run: { failedCalls: [], steps: 1, toolCalls: [] },
  status: "finished" as const,
  stopped: false,
};

const releaseAge = {
  result: "violations" as const,
  violations: [
    { name: "eve", publishedAt: new Date("2026-10-07"), version: "1.0.0" },
  ],
};

const setup = () => {
  const octokit = createGitHubClient();
  const log = vi.fn<Log>();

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

  const options = {
    app,
    log,
    dryRun: true,
    openSandbox: () => Promise.resolve(sandbox),
  };

  return { log, octokit, options, sandbox };
};

const fields = {
  dryRun: true,
  installation: 1,
  owner: "publira",
  pullRequest: 31,
  repo: "agents",
};

describe(prepareLintFixAndLog, () => {
  it("returns the attempt the model takes over", async () => {
    const { log, octokit, options, sandbox } = setup();

    const prepare = vi.fn<typeof prepareLintFix>(() =>
      Promise.resolve({ attempt, status: "asking" })
    );

    await expect(
      prepareLintFixAndLog(target, { ...options, jobs: { prepare } })
    ).resolves.toStrictEqual(attempt);
    expect(prepare).toHaveBeenCalledExactlyOnceWith(sandbox, target, {
      botLogin: BOT,
      createReadToken: expect.any(Function),
      dryRun: true,
      octokit,
    });
    expect(log).not.toHaveBeenCalled();
  });

  it("logs a head it settles without the model", async () => {
    const { log, options } = setup();
    const exempt = vi.fn<typeof askReleaseAgeExemption>();

    await expect(
      prepareLintFixAndLog(target, {
        ...options,
        jobs: {
          prepare: () =>
            Promise.resolve({
              result: { headSha: "head", status: "lint-passed" },
              status: "settled",
            }),
          exempt,
        },
      })
    ).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledExactlyOnceWith(
      "info",
      "Lint fix evaluated",
      expect.objectContaining({
        ...fields,
        job: "apply-lint-fixes",
        status: "lint-passed",
      })
    );
    expect(exempt).not.toHaveBeenCalled();
  });

  it("asks for an exemption when pnpm refused versions for their age", async () => {
    const { log, octokit, options } = setup();

    const exempt = vi.fn<typeof askReleaseAgeExemption>(() =>
      Promise.reject(new Error("Server Error"))
    );

    await expect(
      prepareLintFixAndLog(target, {
        ...options,
        jobs: {
          prepare: () =>
            Promise.resolve({
              result: {
                exitCode: 1,
                headSha: "head",
                output: "ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION",
                status: "failed",
                step: "install",
                releaseAge,
              },
              status: "settled",
            }),
          exempt,
        },
      })
    ).resolves.toBeUndefined();
    expect(exempt).toHaveBeenCalledExactlyOnceWith({
      botLogin: BOT,
      dryRun: true,
      headSha: "head",
      owner: "publira",
      pullNumber: 31,
      reading: releaseAge,
      repo: "agents",
      octokit,
    });
    expect(log.mock.calls).toStrictEqual([
      [
        "warn",
        "Lint fix evaluated",
        expect.objectContaining({ status: "failed", step: "install" }),
      ],
      [
        "error",
        "Release age exemption failed",
        expect.objectContaining({
          ...fields,
          error: "Server Error",
          job: "exempt-release-age-violations",
        }),
      ],
    ]);
  });

  it.each([
    ["the job throws", {}, "The sandbox is gone"],
    [
      "the App is not configured",
      { app: undefined },
      "The GitHub App is not configured",
    ],
  ])(
    "logs the failure and asks no model when %s",
    async (_, override, error) => {
      const { log, options } = setup();

      await expect(
        prepareLintFixAndLog(target, {
          ...options,
          ...override,
          jobs: {
            prepare: () => Promise.reject(new Error("The sandbox is gone")),
          },
        })
      ).resolves.toBeUndefined();
      expect(log).toHaveBeenCalledExactlyOnceWith(
        "error",
        "Lint fix failed",
        expect.objectContaining({ ...fields, error, job: "apply-lint-fixes" })
      );
    }
  );
});

describe(finishLintFixAndLog, () => {
  it("settles the attempt with what the model did, and logs it", async () => {
    const { log, octokit, options, sandbox } = setup();

    const finish = vi.fn<typeof finishLintFix>(() =>
      Promise.resolve({
        headSha: "head",
        output: "debugger statement\n",
        reason: "the automatic fix changed nothing",
        status: "unfixed",
      })
    );

    await finishLintFixAndLog(
      target,
      { attempt, outcome },
      { ...options, jobs: { finish } }
    );

    expect(finish).toHaveBeenCalledExactlyOnceWith(
      sandbox,
      target,
      { attempt, outcome },
      { botLogin: BOT, dryRun: true, octokit }
    );
    expect(log).toHaveBeenCalledExactlyOnceWith(
      "info",
      "Lint fix evaluated",
      expect.objectContaining({ ...fields, status: "unfixed" })
    );
  });

  it("logs a failure instead of throwing it", async () => {
    const { log, options } = setup();

    await finishLintFixAndLog(
      target,
      { attempt, outcome },
      {
        ...options,
        jobs: { finish: () => Promise.reject(new Error("Server Error")) },
      }
    );

    expect(log).toHaveBeenCalledExactlyOnceWith(
      "error",
      "Lint fix failed",
      expect.objectContaining({ error: "Server Error", modelInvoked: true })
    );
  });
});
