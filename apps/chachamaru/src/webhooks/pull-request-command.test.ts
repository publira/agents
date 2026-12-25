import { createGitHubClient } from "@publira/github";
import type { GitHubApp } from "@publira/github";
import { describe, expect, it, vi } from "vitest";

import type { approveOnCommand } from "#jobs/approve-on-command.ts";
import {
  BOT,
  fakeReviewedPullRequest,
} from "#jobs/fake-reviewed-pull-request.ts";
import { receiveCommand } from "#jobs/receive-command.ts";
import type { Log } from "#runtime/log.ts";

import { createApprovalCommandHandlers } from "./approval-commands.ts";
import { combineWebhookHandlers } from "./receive-webhook.ts";
import { createStatusCommandHandlers } from "./status-commands.ts";
import { createTrimCommandHandlers } from "./trim-commands.ts";

const APPROVE = "@chachamaru-bot approve";
const TRIM = "@chachamaru-bot trim-after-trailers";
const STATUS = "@chachamaru-bot status";
const REACTION = "POST /repos/publira/agents/issues/comments/50/reactions";

const DISCLOSURE = "Assisted-by: Claude Code";

/** Runs the handlers of the commands with their own jobs. */
const setup = ({
  approve,
  dryRun = false,
}: { approve?: typeof approveOnCommand; dryRun?: boolean } = {}) => {
  const github = fakeReviewedPullRequest();

  github.pull.messages = [`feat: x\n\n${DISCLOSURE}`];
  github.pull.body = `Text.\n\n${DISCLOSURE}`;

  const app: GitHubApp = {
    getBotLogin: () => Promise.resolve(BOT),
    getInstallationOctokit: () => Promise.resolve(github.octokit),
    getRepositoryOctokit: () => Promise.reject(new Error("unused")),
    octokit: createGitHubClient(),
  };

  const log = vi.fn<Log>();
  const readSettings = () => ({ dryRun, renovateAutoMerge: false });

  const handlers = combineWebhookHandlers(
    createApprovalCommandHandlers({ approve, readSettings }),
    createStatusCommandHandlers({ readSettings }),
    createTrimCommandHandlers({ readSettings })
  );

  return {
    ...github,
    deliver: async (
      body: string,
      { action = "created", pullRequest = true, type = "User" } = {}
    ) => {
      await handlers.issue_comment?.(
        {
          id: "delivery-1",
          name: "issue_comment",
          payload: {
            action,
            comment: {
              created_at: "2026-12-23T06:10:00Z",
              html_url:
                "https://github.com/publira/agents/pull/70#issuecomment-50",
              id: 50,
              user: { login: "ykzts", type },
              body,
            },
            installation: { id: 42 },
            issue: { number: 70, ...(pullRequest && { pull_request: {} }) },
            repository: { name: "agents", owner: { login: "publira" } },
          },
        },
        { app, log }
      );
    },
    log,
  };
};

describe("the acknowledgement of a command", () => {
  it("reacts to the comment before the bot approves", async () => {
    const github = setup();

    await github.deliver(APPROVE);

    expect([...github.reactions]).toStrictEqual(["eyes"]);
    expect(github.writes).toStrictEqual([
      REACTION,
      "POST /reviews",
      "POST /reviews/100/events",
    ]);
    expect(github.log).toHaveBeenCalledWith(
      "info",
      "Command acknowledgement evaluated",
      {
        dryRun: false,
        installation: 42,
        job: "acknowledge-command",
        modelInvoked: false,
        owner: "publira",
        pullRequest: 70,
        reaction: 7,
        reactionCreated: true,
        repo: "agents",
        requestAuthor: "ykzts",
        requestComment: 50,
        status: "acknowledged",
      }
    );
  });

  it("reacts to the comment before the bot trims the description", async () => {
    const github = setup();
    github.pull.body += "\n\n---\nFooter.";

    await github.deliver(TRIM);

    expect([...github.reactions]).toStrictEqual(["eyes"]);
    expect(github.writes).toStrictEqual([REACTION, "PATCH "]);
  });

  it.each([APPROVE, TRIM])(
    "reacts when the bot then changes nothing on %s",
    async (command) => {
      const github = setup();
      github.pull.state = "closed";

      await github.deliver(command);

      expect(github.writes).toStrictEqual([REACTION]);
    }
  );

  it("reacts to the comment before the bot answers with the status", async () => {
    const github = setup();

    await github.deliver(STATUS);

    expect([...github.reactions]).toStrictEqual(["eyes"]);
    expect(github.writes).toStrictEqual([
      REACTION,
      "POST /repos/publira/agents/issues/70/comments",
    ]);
  });

  it("reacts when the operation then fails", async () => {
    const github = setup({
      approve: async (options) => {
        await receiveCommand("approve", options);

        throw new Error("Server Error");
      },
    });

    await expect(github.deliver(APPROVE)).rejects.toThrow("Server Error");

    expect(github.writes).toStrictEqual([REACTION]);
    expect(github.log).toHaveBeenCalledWith(
      "error",
      "Approval command failed",
      expect.objectContaining({ error: "Server Error" })
    );
  });

  it("keeps one reaction and one approval on a redelivery", async () => {
    const github = setup();

    await github.deliver(APPROVE);
    await github.deliver(APPROVE);

    expect([...github.reactions]).toStrictEqual(["eyes"]);
    expect(github.states()).toStrictEqual(["APPROVED"]);
    expect(github.log).toHaveBeenCalledWith(
      "info",
      "Command acknowledgement evaluated",
      expect.objectContaining({ reactionCreated: false })
    );
  });

  it("keeps one reaction between concurrent deliveries", async () => {
    const github = setup();

    await Promise.all([github.deliver(TRIM), github.deliver(TRIM)]);

    expect([...github.reactions]).toStrictEqual(["eyes"]);
  });

  it.each([403, 500])(
    "logs a reaction that failed with %i and approves all the same",
    async (status) => {
      const github = setup();
      github.reacting.status = status;

      await github.deliver(APPROVE);

      expect(github.states()).toStrictEqual(["APPROVED"]);
      expect(github.log).toHaveBeenCalledWith(
        "warn",
        "Command acknowledgement failed",
        expect.objectContaining({
          error: expect.stringContaining("Refused"),
          errorStatus: status,
          job: "acknowledge-command",
          requestComment: 50,
          status: "failed",
        })
      );
      expect(github.log).toHaveBeenCalledWith(
        "info",
        "Approval command evaluated",
        expect.objectContaining({ status: "approved" })
      );
    }
  );

  it("only logs the reaction in a dry run", async () => {
    const github = setup({ dryRun: true });

    await github.deliver(APPROVE);

    expect(github.writes).toStrictEqual([]);
    expect(github.log).toHaveBeenCalledWith(
      "info",
      "Command acknowledgement evaluated",
      expect.objectContaining({ dryRun: true, status: "would-acknowledge" })
    );
  });

  it.each([
    ["an ordinary comment", "Looks good.", {}],
    ["an incidental mention", "Thanks, @chachamaru-bot approve worked.", {}],
    ["a quoted command", `> ${APPROVE}`, {}],
    ["a malformed command", `${APPROVE} please`, {}],
    ["an unknown command", "@chachamaru-bot merge", {}],
    ["an edited comment", APPROVE, { action: "edited" }],
    ["a comment on an issue", APPROVE, { pullRequest: false }],
    ["a bot's comment", APPROVE, { type: "Bot" }],
  ])("does not react to %s", async (_label, body, event) => {
    const github = setup();

    await github.deliver(body, event);

    expect(github.writes).toStrictEqual([]);
  });

  it.each([APPROVE, STATUS, TRIM])(
    "does not react to %s by someone who cannot write",
    async (command) => {
      const github = setup();
      github.access.permission = "read";

      await github.deliver(command);

      expect(github.writes).toStrictEqual([]);
    }
  );
});
