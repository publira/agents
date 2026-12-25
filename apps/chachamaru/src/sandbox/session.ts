import type { SandboxSession } from "eve/sandbox";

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
}

/** The sandbox of an eve session, as the jobs that run in one use it. */
export interface SessionSandbox extends Sandbox {
  /**
   * The sandbox's workspace, an absolute path, which eve's file tools and
   * `bash` start from: the jobs check the repository out there.
   */
  worktree: string;
  /** Cuts the sandbox off from the network for the rest of its life. */
  denyNetwork: () => Promise<void>;
}

// How long a command that ran out of time has to stop before it is killed,
// and how long the sandbox has to tell of it.
const KILL_AFTER_SECONDS = 5;
const ANSWER_RESERVE_MS = 30_000;

// Ends the quoted string, adds an escaped quote, and starts another one.
const ESCAPED_QUOTE = String.raw`'\''`;

const quote = (word: string) => `'${word.replaceAll("'", ESCAPED_QUOTE)}'`;

/**
 * Lets a job run commands in the sandbox of its session. eve runs a line of
 * shell, so every word of the command is quoted. A command that runs out of
 * time ends with exit code 124, as `timeout` has it, with its children.
 */
export const createSessionSandbox = (
  sandbox: Pick<SandboxSession, "resolvePath" | "run"> & {
    setNetworkPolicy: (policy: "deny-all") => PromiseLike<void>;
  }
): SessionSandbox => ({
  async denyNetwork() {
    await sandbox.setNetworkPolicy("deny-all");
  },
  async run({ cmd, args = [], cwd, env, timeoutMs }) {
    const { exitCode, stderr, stdout } = await sandbox.run({
      command: [
        "timeout",
        `--kill-after=${KILL_AFTER_SECONDS}`,
        String(timeoutMs / 1000),
        cmd,
        ...args,
      ]
        .map(quote)
        .join(" "),
      env: { ...env },
      signal: AbortSignal.timeout(timeoutMs + ANSWER_RESERVE_MS),
      workingDirectory: cwd,
    });

    return { exitCode, stderr, stdout };
  },
  worktree: sandbox.resolvePath("."),
});
