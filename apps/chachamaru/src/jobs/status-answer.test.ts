import { describe, expect, it } from "vitest";

import { formatStatusAnswer } from "./status-answer.ts";
import type { PullRequestStatus } from "./status-answer.ts";

const HEAD = "4658aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

const status = (
  fields: Partial<PullRequestStatus> = {}
): PullRequestStatus => ({
  approvalGrounds: [],
  changeRequest: {
    grounds: {
      "agent-disclosures": "no commit discloses an agent",
      "config-files":
        "it changes no file under .chachamaru/ that the bot reads",
      "squash-commit": "its squash commit would pass commitlint",
    },
    ownPullRequest: false,
    stands: false,
    status: "left",
  },
  evaluatedAt: new Date("2026-12-23T06:10:05Z"),
  headSha: HEAD,
  reviewSize: { label: "size/s", score: 80, status: "would-add" },
  ...fields,
});

type Renovate = NonNullable<PullRequestStatus["renovate"]>;

const failedChecks = (names: string): Renovate => ({
  approval: {
    conditions: [
      { condition: "author", detail: "opened by renovate[bot]", passed: true },
      { condition: "checks", detail: `failed: ${names}`, passed: false },
    ],
    headSha: HEAD,
    status: "skipped",
  },
  autoMerge: {
    headSha: HEAD,
    reason: "the bot's approval of 4658aaa does not stand",
    status: "declined",
  },
});

const PRECEDENT =
  "publira/website#120 made the same updates, and ykzts approved the head it was merged at";

const approvable: Renovate = {
  approval: {
    body: "",
    conditions: [{ condition: "precedent", detail: PRECEDENT, passed: true }],
    headSha: HEAD,
    precedent: {
      approvedBy: "ykzts",
      mergedAt: new Date("2026-10-04T05:47:28Z"),
      number: 120,
      owner: "publira",
      repo: "website",
      updates: [],
      url: "https://github.com/publira/website/pull/120",
    },
    status: "would-approve",
  },
  autoMerge: {
    headSha: HEAD,
    mergeMethod: "SQUASH",
    mergeQueue: true,
    status: "would-merge",
  },
};

describe(formatStatusAnswer, () => {
  it("lists what applies to any pull request", () => {
    expect(formatStatusAnswer(status())).toBe(`<!-- chachamaru:status -->

What Chachamaru makes of ${HEAD}, evaluated at 2026-12-23T06:10:05.000Z as in a dry run, by fixed rules and without a model:

- **Request for changes** (\`request-changes\`): \`left\`. No request for changes by the bot stands.
  - Agent disclosures: \`no commit discloses an agent\`.
  - The squash commit's message: \`its squash commit would pass commitlint\`.
  - The bot's configuration files: \`it changes no file under .chachamaru/ that the bot reads\`.
- **Review size** (\`label-review-size\`): \`would-add\`. The changes score 80, which is \`size/s\`.
- **The bot's approval**: none of this head stands.

Giving the command again updates this comment.`);
  });

  it("names the condition that a Renovate pull request fails, and what it leaves out", () => {
    const answer = formatStatusAnswer(
      status({ renovate: failedChecks("Test, @ykzts") })
    );

    expect(answer).toContain(
      "- **Renovate approval** (`approve-equivalent-renovate-update`): `skipped`. The condition `checks` does not hold: `failed: Test, @ykzts`.\n"
    );
    expect(answer).toContain(
      "- **Renovate auto-merge** (`auto-merge-renovate-update`): `declined`. `the bot's approval of 4658aaa does not stand`.\n"
    );
    expect(answer).toContain("Not evaluated here: ");
  });

  it("names the precedent and the merge method", () => {
    const answer = formatStatusAnswer(status({ renovate: approvable }));

    expect(answer).toContain(
      `\`would-approve\`. Every condition holds. The precedent: \`${PRECEDENT}\`.\n`
    );
    expect(answer).toContain("`would-merge`. The merge method: `SQUASH`.\n");
  });

  it.each([
    ["stands", "The bot approved this head on a precedent."],
    [
      "dismissed",
      "The bot's approval of this head on a precedent was dismissed, and the bot submits no other for the same head.",
    ],
  ] as const)(
    "tells that an approval on a precedent that is %s keeps the head from another",
    (submitted, sentence) => {
      expect(
        formatStatusAnswer(status({ renovate: { ...approvable, submitted } }))
      ).toContain(
        `\`already-reviewed\`. ${sentence} Evaluated again: Every condition holds.`
      );
    }
  );

  it("tells that auto-merge is off, and what the bot takes back", () => {
    const { approval } = approvable;

    expect(
      formatStatusAnswer(
        status({
          renovate: {
            approval,
            autoMerge: { headSha: HEAD, status: "disabled" },
          },
        })
      )
    ).toContain("`disabled`. Auto-merge is turned off for the bot.\n");
    expect(
      formatStatusAnswer(
        status({
          renovate: {
            approval,
            autoMerge: {
              headSha: HEAD,
              reason: "it has conflicts",
              status: "declined",
              withdrew: "the decision no longer holds: it has conflicts",
            },
          },
        })
      )
    ).toContain(
      "`declined`. `it has conflicts`. The bot's next evaluation takes back what it enabled: `the decision no longer holds: it has conflicts`.\n"
    );
  });

  it("names the grounds of the approval that stands", () => {
    expect(
      formatStatusAnswer(
        status({ approvalGrounds: ["precedent", "command", "codex-review"] })
      )
    ).toContain(
      "- **The bot's approval** of this head stands, on a precedent and a maintainer's command and Codex's code review."
    );
  });

  it("stays within what GitHub takes for a comment", () => {
    const answer = formatStatusAnswer(
      status({ renovate: failedChecks("Test, ".repeat(20_000)) })
    );

    expect(answer.length).toBeLessThan(10_000);
  });
});
