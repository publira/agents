import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FUNCTION_DURATION_MS } from "#runtime/function-deadline.ts";

import { isRegenerating, startSession } from "./start-session.ts";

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

const lintFix = { job: "lint-fix" as const, target };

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

describe(startSession, () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("starts a session of its own for the head", async () => {
    const { channel, from, resolveSession, send } = setup();

    await expect(startSession(channel, lintFix)).resolves.toMatchObject({
      sessionId: "session-1",
    });
    expect(resolveSession).toHaveBeenCalledExactlyOnceWith(KEY);
    expect(from).toHaveBeenCalledExactlyOnceWith(KEY);
    expect(send).toHaveBeenCalledExactlyOnceWith(
      "Fix the lint findings.",
      expect.objectContaining({
        idempotencyKey: KEY,
        state: { work: lintFix },
      })
    );
  });

  it.each([
    [
      {
        job: "regeneration" as const,
        target: {
          branch: "renovate/buf",
          headSha: "head",
          installationId: 1,
          owner: "publira",
          private: false,
          pullNumber: 31,
          repo: "agents",
          targets: [],
        },
      },
      "regeneration:publira/agents#31@head",
    ],
    [
      {
        job: "skills-update" as const,
        target: {
          branch: "main",
          installationId: 1,
          owner: "publira",
          private: false,
          repo: "agents",
        },
      },
      "skills-update:publira/agents",
    ],
  ])("starts the $job at an address of its own", async (work, address) => {
    const { channel, from, send } = setup();

    await startSession(channel, work);

    expect(from).toHaveBeenCalledExactlyOnceWith(address);
    expect(send).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      expect.objectContaining({ idempotencyKey: address, state: { work } })
    );
  });

  it("ends a session first whose settling was interrupted", async () => {
    vi.setSystemTime(Date.parse(SETTLED_AT) + FUNCTION_DURATION_MS + 1);
    const session = sessionWith({ settled: true });
    const { channel, send } = setup(session);

    await startSession(channel, lintFix);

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

    await startSession(channel, lintFix);

    expect(session.end).not.toHaveBeenCalled();
    // eve drops the message, whose key the session has seen.
    expect(send).toHaveBeenCalledOnce();
  });
});

describe(isRegenerating, () => {
  const head = {
    headSha: "head",
    owner: "publira",
    pullNumber: 31,
    repo: "agents",
  };

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ["no session has the head", undefined, false],
    ["its session runs", sessionWith({ settled: false }), true],
    ["its session was left behind", sessionWith({ settled: true }), false],
  ])("tells when %s", async (_, session, expected) => {
    vi.setSystemTime(Date.parse(SETTLED_AT) + FUNCTION_DURATION_MS + 1);
    const { resolveSession } = setup(session);

    await expect(isRegenerating(resolveSession, head)).resolves.toBe(expected);
    expect(resolveSession).toHaveBeenCalledExactlyOnceWith(
      "regeneration:publira/agents#31@head"
    );
  });
});
