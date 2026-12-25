import { emptySessionView, foldEvents } from "eve/events";
import type { Fact } from "eve/events";
import { describe, expect, it } from "vitest";

import {
  countSteps,
  describeFailedCall,
  lintFindingsPrompt,
  readLintFindingsOutcome,
} from "./lint-findings.ts";
import { LINT_FINDINGS_MODEL } from "./models.ts";

const TURN = "turn_0";
const AT = "2026-10-10T00:00:00.000Z";

// The record of a session, one fact for each line.
const viewOf = (facts: readonly Fact[]) =>
  foldEvents(
    emptySessionView(),
    facts.map((fact, line) => ({
      ...fact,
      meta: { at: AT, endOfLine: true, position: { index: 0, line } },
    }))
  );

const started: Fact[] = [
  {
    data: {
      cause: { deliveryId: "delivery" },
      follows: null,
      turnId: TURN,
    },
    type: "turn.started",
  },
];

// A model call that finished.
const step = (runId: string, responseModelId?: string): Fact[] => [
  { data: { owner: { turnId: TURN }, runId }, type: "model.requested" },
  {
    data: { attempt: 0, modelId: LINT_FINDINGS_MODEL, runId },
    type: "model.started",
  },
  {
    data: {
      outcome: "completed",
      runId,
      ...(responseModelId !== undefined && { responseModelId }),
    },
    type: "model.settled",
  },
];

// A tool call of a model call, with its output.
const toolCall = (
  runId: string,
  name: string,
  output: { exitCode: number } | string
): Fact[] => {
  const callId = `${runId}-${name}`;

  return [
    {
      data: {
        callId,
        capability: { kind: "tool", name },
        input: {},
        owner: { runId },
      },
      type: "call.requested",
    },
    { data: { callId }, type: "call.started" },
    { data: { outcome: "completed", callId, output }, type: "call.settled" },
  ];
};

const NOTHING_FAILED = { failedCalls: [] };

describe(lintFindingsPrompt, () => {
  it("tells the model the check, its output, and the automatic fix's diff", () => {
    expect(
      lintFindingsPrompt({
        command: "pnpm exec ultracite check",
        diff: "-a\n+b\n",
        output: "debugger statement\n",
        worktree: "/workspace",
      })
    ).toBe(
      [
        "`pnpm exec ultracite check` fails in the repository at /workspace. The end of its output:",
        "",
        "```",
        "debugger statement",
        "```",
        "",
        "`ultracite fix` changed the working tree from the commit it started from:",
        "",
        "```diff",
        "-a",
        "+b",
        "```",
      ].join("\n")
    );
  });

  it("says that the automatic fix changed nothing", () => {
    expect(
      lintFindingsPrompt({
        command: "npm exec -- ultracite check",
        diff: "",
        output: "debugger statement\n",
        worktree: "/workspace",
      })
    ).toContain("`ultracite fix` changed nothing.");
  });
});

describe(describeFailedCall, () => {
  it("cuts a long message", () => {
    expect(
      describeFailedCall({
        code: "MODEL_CALL_FAILED",
        message: "x".repeat(900),
      })
    ).toHaveLength(500);
  });
});

describe(readLintFindingsOutcome, () => {
  it("tells what a model that finished did", () => {
    const view = viewOf([
      ...started,
      ...step("run_0"),
      ...toolCall("run_0", "bash", { exitCode: 1 }),
      ...step("run_1"),
      ...toolCall("run_1", "edit_file", "Edited src/index.ts"),
      ...step("run_2", "claude-served"),
      {
        data: {
          kind: "text",
          partId: "part",
          phase: "answer",
          runId: "run_2",
          value: "Removed the debugger statement.",
        },
        type: "content.completed",
      },
      {
        data: { outcome: "completed", reply: ["part"], turnId: TURN },
        type: "turn.settled",
      },
    ]);

    expect(
      readLintFindingsOutcome(
        view,
        { outcome: "completed", turnId: TURN },
        { failedCalls: ["RATE_LIMITED: Try again"] }
      )
    ).toStrictEqual({
      model: "claude-served",
      run: {
        failedCalls: ["RATE_LIMITED: Try again"],
        reply: "Removed the debugger statement.",
        steps: 3,
        toolCalls: ["bash (exit 1)", "edit_file"],
      },
      status: "finished",
      stopped: false,
    });
  });

  it.each(["steps", "time"] as const)(
    "counts a model stopped for its %s as one that finished",
    (stopReason) => {
      const view = viewOf([...started, ...step("run_0")]);

      expect(countSteps(view, TURN)).toBe(1);
      expect(
        readLintFindingsOutcome(
          view,
          { outcome: "cancelled", turnId: TURN },
          { failedCalls: [], stopReason }
        )
      ).toStrictEqual({
        model: LINT_FINDINGS_MODEL,
        run: { failedCalls: [], steps: 1, toolCalls: [], stopReason },
        status: "finished",
        stopped: true,
      });
    }
  );

  it("fails when the model call fails", () => {
    expect(
      readLintFindingsOutcome(
        viewOf(started),
        {
          error: { code: "MODEL_CALL_FAILED", message: "The gateway is down" },
          outcome: "failed",
          turnId: TURN,
        },
        NOTHING_FAILED
      )
    ).toStrictEqual({
      error: "MODEL_CALL_FAILED: The gateway is down",
      run: { failedCalls: [], steps: 0, toolCalls: [] },
      status: "failed",
    });
  });

  it("fails when something else cancelled the turn", () => {
    expect(
      readLintFindingsOutcome(
        viewOf(started),
        { outcome: "cancelled", turnId: TURN },
        NOTHING_FAILED
      )
    ).toMatchObject({ error: "the turn was cancelled", status: "failed" });
  });
});
