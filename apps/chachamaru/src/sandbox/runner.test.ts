import { describe, expect, it, vi } from "vitest";

import {
  limitSandboxesToDeadline,
  SandboxDeadlineError,
  WRITES_RESERVE_MS,
} from "./runner.ts";
import type { Sandbox, SandboxOptions, SandboxRunner } from "./runner.ts";

const sandbox: Sandbox = {
  denyNetwork: () => Promise.resolve(),
  run: () => Promise.resolve({ exitCode: 0, stderr: "", stdout: "" }),
  stopsAt: 0,
  writeFile: () => Promise.resolve(),
};

// A runner whose function has this much time left, and the sandboxes it
// started.
const setup = (secondsLeft: number) => {
  const started: SandboxOptions[] = [];

  const runner: SandboxRunner = (task, options) => {
    started.push(options);

    return task(sandbox);
  };

  return {
    limited: limitSandboxesToDeadline(runner, 1_000_000, () =>
      Math.round(1_000_000 - secondsLeft * 1000)
    ),
    started,
  };
};

describe(limitSandboxesToDeadline, () => {
  it("starts a sandbox that stops with the writes' time left", async () => {
    const { limited, started } = setup(690 + WRITES_RESERVE_MS / 1000);

    await expect(
      limited(() => Promise.resolve("done"), { timeoutMs: 690_000, vcpus: 4 })
    ).resolves.toBe("done");
    expect(started).toStrictEqual([{ timeoutMs: 690_000, vcpus: 4 }]);
  });

  it("refuses a sandbox that would leave the writes too little time", async () => {
    const { limited, started } = setup(749.5);
    const task = vi.fn<() => Promise<void>>(() => Promise.resolve());

    const run = limited(task, { timeoutMs: 690_000 });

    await expect(run).rejects.toThrow(SandboxDeadlineError);
    await expect(run).rejects.toThrow(
      "749 seconds are left of the function, too few for a sandbox of 690 seconds and 60 more for the writes after it"
    );
    expect(started).toStrictEqual([]);
    expect(task).not.toHaveBeenCalled();
  });

  it("counts no time left once the deadline passed", async () => {
    const { limited } = setup(-5);

    await expect(
      limited(() => Promise.resolve(), { timeoutMs: 30_000 })
    ).rejects.toThrow(
      "0 seconds are left of the function, too few for a sandbox of 30 seconds and 60 more for the writes after it"
    );
  });
});
