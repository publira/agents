import { execFile } from "node:child_process";

import { describe, expect, it, vi } from "vitest";

import { createSessionSandbox } from "./session.ts";

// Runs the line of shell on this machine, as eve's sandboxes do on theirs.
const localSession = () => {
  const setNetworkPolicy = vi.fn<(policy: "deny-all") => Promise<void>>(() =>
    Promise.resolve()
  );

  const session = createSessionSandbox({
    resolvePath: () => process.cwd(),
    run: ({ command, workingDirectory, env }) =>
      // oxlint-disable-next-line promise/avoid-new -- wraps a callback API
      new Promise((resolve) => {
        const child = execFile(
          "/bin/bash",
          ["-c", command],
          { cwd: workingDirectory, env: { ...process.env, ...env } },
          (_error, stdout, stderr) => {
            resolve({ exitCode: child.exitCode ?? -1, stderr, stdout });
          }
        );
      }),
    setNetworkPolicy,
  });

  return { session, setNetworkPolicy };
};

describe(createSessionSandbox, () => {
  it("passes every argument to the command as it is", async () => {
    const { session } = localSession();
    const args = ["it's", "a b", "$HOME", "`id`", "; false", "", 'say "hi"'];

    await expect(
      session.run({
        args: [
          "-e",
          "console.log(JSON.stringify(process.argv.slice(1)))",
          "--",
          ...args,
        ],
        cmd: "node",
        timeoutMs: 10_000,
      })
    ).resolves.toStrictEqual({
      exitCode: 0,
      stderr: "",
      stdout: `${JSON.stringify(args)}\n`,
    });
  });

  it("runs in the given directory with the given environment", async () => {
    const { session } = localSession();

    await expect(
      session.run({
        args: ["-c", 'printf "%s %s" "$PWD" "$CI"'],
        cmd: "sh",
        cwd: "/usr",
        env: { CI: "true" },
        timeoutMs: 10_000,
      })
    ).resolves.toMatchObject({ exitCode: 0, stdout: "/usr true" });
  });

  it("ends a command that runs out of time with exit code 124", async () => {
    const { session } = localSession();

    await expect(
      session.run({ args: ["10"], cmd: "sleep", timeoutMs: 100 })
    ).resolves.toMatchObject({ exitCode: 124 });
  });

  it("denies every network connection", async () => {
    const { session, setNetworkPolicy } = localSession();

    await session.denyNetwork();

    expect(setNetworkPolicy).toHaveBeenCalledExactlyOnceWith("deny-all");
  });
});
