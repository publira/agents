import path from "node:path";

import { Sandbox as VercelSandbox } from "@vercel/sandbox";

import { loggableFailure } from "#runtime/log.ts";
import type { Log } from "#runtime/log.ts";

export interface SandboxCommand {
  cmd: string;
  args?: readonly string[];
  /** An absolute path. */
  cwd?: string;
  env?: Readonly<Record<string, string>>;
  /** Kills the command once it has run this long. */
  timeoutMs: number;
}

export interface SandboxCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** A Linux machine, isolated from the app runtime, that runs commands. */
export interface Sandbox {
  run: (command: SandboxCommand) => Promise<SandboxCommandResult>;
  /** Writes a file, creating its directory; `file` is an absolute path. */
  writeFile: (file: string, content: string) => Promise<void>;
  /** Cuts the sandbox off from the network for the rest of its life. */
  denyNetwork: () => Promise<void>;
  /**
   * When the sandbox stops at the latest, in milliseconds since the epoch,
   * whether or not the task has settled.
   */
  stopsAt: number;
}

/**
 * Starts a new sandbox, runs `task` in it, and discards the sandbox once the
 * task settles. Nothing of the app runtime reaches the sandbox, its
 * environment variables and credentials included, unless `task` passes it.
 */
export type SandboxRunner = <T>(
  task: (sandbox: Sandbox) => Promise<T>,
  options: SandboxOptions
) => Promise<T>;

/** What a task needs of the sandbox it runs in. */
export interface SandboxOptions {
  /**
   * How long the sandbox may live. Vercel stops it then, even when the task
   * never settles, such as when the function running it times out.
   */
  timeoutMs: number;
  /**
   * How many vCPUs the sandbox has; each brings 2 GB of memory. Two unless
   * the task needs more.
   */
  vcpus?: number;
}

const DEFAULT_VCPUS = 2;

/**
 * How much of the function a job needs after its sandbox stops, for the
 * GitHub writes of what came out of it: a commit, a comment, and minimizing
 * the earlier comments, each a few requests.
 */
export const WRITES_RESERVE_MS = 60_000;

/**
 * The sandbox would not stop, with the time for the writes after it, before
 * the function running the job is stopped. The job leaves the pull request
 * to a later run.
 */
export class SandboxDeadlineError extends Error {
  override name = "SandboxDeadlineError";
}

/**
 * Starts a sandbox through `runner` only when it stops, at its timeout, at
 * least {@link WRITES_RESERVE_MS} before `deadline`, and refuses it with a
 * {@link SandboxDeadlineError} otherwise. A function that is stopped while
 * a job waits for its sandbox stops the job before its writes, and the next
 * run starts on the same head again.
 */
export const limitSandboxesToDeadline =
  (
    runner: SandboxRunner,
    deadline: number,
    now: () => number = Date.now
  ): SandboxRunner =>
  (task, options) => {
    const left = deadline - now();

    if (options.timeoutMs + WRITES_RESERVE_MS > left) {
      return Promise.reject(
        new SandboxDeadlineError(
          `${Math.max(0, Math.floor(left / 1000))} seconds are left of the function, too few for a sandbox of ${options.timeoutMs / 1000} seconds and ${WRITES_RESERVE_MS / 1000} more for the writes after it`
        )
      );
    }

    return runner(task, options);
  };

export interface VercelSandboxRunnerOptions {
  log: Log;
}

/**
 * Runs each task in a new Vercel Sandbox, with Vercel's default image, for
 * as long and with the vCPUs the task asks for. The SDK authenticates with
 * the Vercel project's OIDC token: on Vercel without setup, and locally
 * from `VERCEL_OIDC_TOKEN`, which `vercel env pull` writes.
 */
export const createVercelSandboxRunner =
  ({ log }: VercelSandboxRunnerOptions): SandboxRunner =>
  async (task, { timeoutMs, vcpus = DEFAULT_VCPUS }) => {
    // Counted from before the request, so never later than Vercel's count.
    const stopsAt = Date.now() + timeoutMs;

    // A sandbox that is not persistent keeps nothing once it stops.
    const sandbox = await VercelSandbox.create({
      persistent: false,
      resources: { vcpus },
      timeout: timeoutMs,
    });

    try {
      return await task({
        async denyNetwork() {
          await sandbox.update({ networkPolicy: "deny-all" });
        },
        async run({ cmd, args = [], cwd, env, timeoutMs: commandTimeoutMs }) {
          const command = await sandbox.runCommand({
            cmd,
            cwd,
            args: [...args],
            env: { ...env },
            timeoutMs: commandTimeoutMs,
          });

          const [stdout, stderr] = await Promise.all([
            command.stdout(),
            command.stderr(),
          ]);

          return { exitCode: command.exitCode, stderr, stdout };
        },
        async writeFile(file, content) {
          await sandbox.fs.mkdir(path.posix.dirname(file), { recursive: true });
          await sandbox.fs.writeFile(file, content);
        },
        stopsAt,
      });
    } finally {
      // The sandbox stops at its timeout anyway, so a failed delete is
      // logged rather than hide how the task went.
      try {
        await sandbox.delete();
      } catch (error) {
        log("warn", "Sandbox not deleted; it stops at its timeout", {
          ...loggableFailure.safeParse(error).data,
          sandbox: sandbox.name,
        });
      }
    }
  };
