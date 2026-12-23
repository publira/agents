import { describe, expect, it } from "vitest";

import { isApprovalCommand } from "./approval-command.ts";

const BOT = "chachamaru-bot[bot]";

describe(isApprovalCommand, () => {
  it.each([
    "@chachamaru-bot approve",
    "@Chachamaru-Bot  Approve",
    "\r\n  @chachamaru-bot approve \r\n",
  ])("reads %j as the command", (body) => {
    expect(isApprovalCommand(body, BOT)).toBeTruthy();
  });

  it.each([
    "",
    "approve",
    "@chachamaru-bot",
    "@chachamaru-bot add",
    "@chachamaru-bot approved",
    "@chachamaru-bot approve?",
    "@chachamaru-bot approve this",
    "@chachamaru-bot\napprove",
    "Please @chachamaru-bot approve",
    "@chachamaru-bot approve\n\nLooks good.",
    "Not yet:\n\n@chachamaru-bot approve",
    "@chachamaru-bot-test approve",
    "@coderabbitai approve",
    "> @chachamaru-bot approve",
    "- @chachamaru-bot approve",
    "`@chachamaru-bot approve`",
    "```\n@chachamaru-bot approve\n```",
    "    @chachamaru-bot approve",
    "\t@chachamaru-bot approve",
    "<!-- @chachamaru-bot approve -->",
  ])("does not read %j as the command", (body) => {
    expect(isApprovalCommand(body, BOT)).toBeFalsy();
  });
});
