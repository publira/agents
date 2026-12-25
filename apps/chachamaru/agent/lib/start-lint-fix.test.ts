import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FUNCTION_DURATION_MS } from "#runtime/function-deadline.ts";

import { startLintFixSession } from "./start-lint-fix.ts";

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

const KEY = "lint-fix:publira/agents#31@head";
const SETTLED_AT = "2026-10-10T00:00:00.000Z";

// A session whose turn started and, unless it still runs, settled.
const sessionWith = ({ settled }: { settled: boolean }) => {
  const facts = [
    {
      data: { cause: { deliveryId: "d" }, follows: null, turnId: "turn_0" },
      type: "turn.started",
    },
    ...(settled
      ? [
          {
            data: { outcome: "completed", turnId: "turn_0" },
            type: "turn.settled",
          },
        ]
      : []),
  ];

  const events = facts.map((fact, line) => ({
    ...fact,
    meta: { at: SETTLED_AT, endOfLine: true, position: { index: 0, line } },
  }));

  return {
    end: vi.fn<() => Promise<object>>(() => Promise.resolve({})),
    stream: () => ReadableStream.from(events),
  };
};

const setup = (session?: ReturnType<typeof sessionWith>) => {
  const send = vi.fn<
    (
      message: string,
      options: { idempotencyKey: string }
    ) => Promise<{ sessionId: string }>
  >(() => Promise.resolve({ sessionId: "session-1" }));

  const from = vi.fn<(address: string) => { send: typeof send }>(() => ({
    send,
  }));

  const resolveSession = vi.fn<(address: string) => Promise<typeof session>>(
    () => Promise.resolve(session)
  );

  return { channel: { from, resolveSession }, from, resolveSession, send };
};

describe(startLintFixSession, () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("starts a session of its own for the head", async () => {
    const { channel, from, resolveSession, send } = setup();

    await expect(startLintFixSession(channel, target)).resolves.toMatchObject({
      sessionId: "session-1",
    });
    expect(resolveSession).toHaveBeenCalledExactlyOnceWith(KEY);
    expect(from).toHaveBeenCalledExactlyOnceWith(KEY);
    expect(send).toHaveBeenCalledExactlyOnceWith(
      "Fix the lint findings.",
      expect.objectContaining({
        idempotencyKey: KEY,
        state: { lintFix: target },
      })
    );
  });

  it("ends a session first whose settling was interrupted", async () => {
    vi.setSystemTime(Date.parse(SETTLED_AT) + FUNCTION_DURATION_MS + 1);
    const session = sessionWith({ settled: true });
    const { channel, send } = setup(session);

    await startLintFixSession(channel, target);

    expect(session.end).toHaveBeenCalledOnce();
    expect(session.end).toHaveBeenCalledBefore(send);
  });

  it.each([
    ["settling its turn", true, FUNCTION_DURATION_MS],
    ["running its turn", false, 10 * FUNCTION_DURATION_MS],
  ])("leaves a session that may be %s", async (_, settled, elapsed) => {
    vi.setSystemTime(Date.parse(SETTLED_AT) + elapsed);
    const session = sessionWith({ settled });
    const { channel, send } = setup(session);

    await startLintFixSession(channel, target);

    expect(session.end).not.toHaveBeenCalled();
    // eve drops the message, whose key the session has seen.
    expect(send).toHaveBeenCalledOnce();
  });
});
