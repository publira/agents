import { createGitHubClient } from "@publira/github";
import type { GitHubApp } from "@publira/github";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import type { Log } from "#runtime/log.ts";

import {
  completeIssueMetadata,
  completeIssueMetadataEverywhere,
  logCompleteIssueMetadataResult,
  RECONCILIATION_INTERVAL_MS,
  summarizeCompleteIssueMetadataResult,
} from "./complete-issue-metadata.ts";
import type {
  IssueClassificationRequest,
  IssueClassifier,
} from "./complete-issue-metadata.ts";

const MODEL = "anthropic/claude-sonnet-5.5";
const REPOSITORY = "/repos/publira/agents";
const ISSUE = `${REPOSITORY}/issues/465`;

const TYPES = [
  { description: "An unexpected problem", id: 1, name: "Bug" },
  { description: "New functionality", id: 2, name: "Feature" },
];

const PRIORITY = {
  data_type: "single_select",
  id: 1,
  name: "Priority",
  node_id: "F1",
  options: [
    { id: 11, name: "High" },
    { id: 12, name: "Low" },
  ],
};

const NOTES = { data_type: "text", id: 2, name: "Notes", node_id: "F2" };

const V1 = { description: null, due_on: null, number: 1, title: "v1" };
const V2 = { description: null, due_on: null, number: 2, title: "v2" };

interface StoredIssue {
  body: string;
  created_at: string;
  issue_field_values: {
    issue_field_id: number;
    issue_field_name: string;
    value: number | string;
  }[];
  labels: { name: string }[];
  milestone: { number: number; title: string } | null;
  number: number;
  repository_url: string;
  state: string;
  title: string;
  type: { name: string } | null;
}

const storedIssue = (overrides: Partial<StoredIssue> = {}): StoredIssue => ({
  body: "The secret body",
  created_at: "2026-12-23T01:05:54Z",
  issue_field_values: [],
  labels: [],
  milestone: null,
  number: 465,
  repository_url: "https://api.github.com/repos/publira/agents",
  state: "open",
  title: "The secret title",
  type: null,
  ...overrides,
});

const COMPLETE: Partial<StoredIssue> = {
  issue_field_values: [
    { issue_field_id: 1, issue_field_name: "Priority", value: 0 },
    { issue_field_id: 2, issue_field_name: "Notes", value: "" },
  ],
  labels: [{ name: "security" }],
  milestone: { number: 1, title: "v1" },
  type: { name: "Bug" },
};

interface Scenario {
  issues?: StoredIssue[];
  milestones?: (typeof V1)[];
  /** The routes, as `METHOD /path`, that answer 403. */
  forbidden?: readonly string[];
  /** The types Priority is pinned to. */
  pinnedToTypes?: readonly string[];
}

const patchBody = z.object({
  milestone: z.number().optional(),
  type: z.string().optional(),
});

const valuesBody = z.object({
  issue_field_values: z
    .array(
      z.object({
        field_id: z.number(),
        value: z.union([z.number(), z.string()]),
      })
    )
    .min(1),
});

const labelsBody = z.object({ labels: z.array(z.string()).min(1) });

/** Applies a write, from its request's body, and answers it as GitHub does. */
const applyWrite = (issue: StoredIssue, route: string, source: string) => {
  const body: unknown = JSON.parse(source);

  if (route.endsWith("/labels")) {
    issue.labels.push(
      ...labelsBody.parse(body).labels.map((name) => ({ name }))
    );

    return Response.json(issue.labels);
  }

  if (route.endsWith("/issue-field-values")) {
    issue.issue_field_values.push(
      ...valuesBody
        .parse(body)
        .issue_field_values.map(({ field_id: id, value }) => ({
          issue_field_id: id,
          issue_field_name: id === 1 ? "Priority" : "Notes",
          value,
        }))
    );

    return Response.json(issue.issue_field_values);
  }

  const { milestone, type } = patchBody.parse(body);

  if (milestone !== undefined) {
    issue.milestone = { number: milestone, title: `v${milestone}` };
  }

  if (type !== undefined) {
    issue.type = { name: type };
  }

  return Response.json(issue);
};

/** publira/agents as GitHub keeps it, with its writes applied. */
const setup = ({
  issues = [storedIssue()],
  milestones = [V1, V2],
  forbidden = [],
  pinnedToTypes = [],
}: Scenario = {}) => {
  const definitions = { milestones: [...milestones] };
  const routes: string[] = [];

  const read = (path: string) => {
    switch (path) {
      case "/app/installations": {
        return Response.json([{ id: 1, suspended_at: null }]);
      }

      case "/installation/repositories": {
        return Response.json({
          repositories: [
            {
              archived: false,
              default_branch: "main",
              name: "agents",
              owner: { login: "publira" },
            },
          ],
          total_count: 1,
        });
      }

      case REPOSITORY: {
        return Response.json({
          description: "Maintenance automation",
          private: false,
        });
      }

      case `${REPOSITORY}/issues`: {
        return Response.json(issues.filter(({ state }) => state === "open"));
      }

      case `${REPOSITORY}/issue-types`: {
        return Response.json(TYPES);
      }

      case "/orgs/publira/issue-fields": {
        return Response.json([PRIORITY, NOTES]);
      }

      case `${REPOSITORY}/labels`: {
        return Response.json([
          { description: "Security related", name: "security" },
          { description: "Tests", name: "testing" },
          { description: "Waits", name: "waiting-for-release" },
        ]);
      }

      case `${REPOSITORY}/milestones`: {
        return Response.json(definitions.milestones);
      }

      case "/graphql": {
        return Response.json({
          data: {
            repository: {
              issueTypes: {
                nodes: pinnedToTypes.map((name) => ({
                  name,
                  pinnedFields: [{ id: PRIORITY.node_id }],
                })),
              },
              pinnedIssueFields: { nodes: [] },
            },
          },
        });
      }

      default: {
        return Response.json({ message: "Not Found" }, { status: 404 });
      }
    }
  };

  const answer = (method: string, path: string, body: string) => {
    const number = /\/issues\/(?<number>\d+)/u.exec(path)?.groups?.number;
    const issue = issues.find((stored) => stored.number === Number(number));

    if (forbidden.includes(`${method} ${path}`)) {
      return Response.json({ message: "Forbidden" }, { status: 403 });
    }

    if (issue !== undefined && method !== "GET") {
      return applyWrite(issue, path, body);
    }

    return issue !== undefined && path.endsWith(`/${number}`)
      ? Response.json(issue)
      : read(path);
  };

  const fetchImpl = vi.fn<typeof fetch>((input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";

    routes.push(`${method} ${url.pathname}`);

    const response = answer(method, url.pathname, String(init?.body));
    Object.defineProperty(response, "url", { value: url.href });

    return Promise.resolve(response);
  });

  return {
    octokit: createGitHubClient({
      fetch: fetchImpl,
      requestPolicy: { retries: 0 },
    }),
    /** The requests that change something. */
    get writes() {
      return routes.filter(
        (route) => !route.startsWith("GET ") && route !== "POST /graphql"
      );
    },
    /** What GitHub defines, for a test to change while the model answers. */
    definitions,
    issues,
  };
};

const classifierOf = (
  proposal: Partial<Awaited<ReturnType<IssueClassifier>>["proposal"]> = {},
  /** Runs while the model answers. */
  meanwhile: () => void = () => {
    // Nothing happens.
  }
) =>
  vi.fn<(request: IssueClassificationRequest) => ReturnType<IssueClassifier>>(
    () => {
      meanwhile();

      return Promise.resolve({
        model: MODEL,
        proposal: {
          fields: [{ fieldId: 1, value: "High" }],
          labels: ["testing"],
          milestone: 2,
          type: "Feature",
          ...proposal,
        },
      });
    }
  );

const options = {
  askOptional: true,
  issueNumber: 465,
  owner: "publira",
  repo: "agents",
};

const stored = ({ issues: [issue] }: { issues: StoredIssue[] }) => ({
  fields: issue?.issue_field_values.map(({ value }) => value),
  labels: issue?.labels.map(({ name }) => name),
  milestone: issue?.milestone?.number,
  type: issue?.type?.name,
});

describe(completeIssueMetadata, () => {
  it("fills in what a new issue lacks, with one model call", async () => {
    const github = setup();
    const classifier = classifierOf();

    const result = await completeIssueMetadata({
      ...options,
      classifier,
      octokit: github.octokit,
    });

    expect(stored(github)).toStrictEqual({
      fields: ["High"],
      labels: ["testing"],
      milestone: 2,
      type: "Feature",
    });
    expect(classifier).toHaveBeenCalledOnce();
    expect(summarizeCompleteIssueMetadataResult(result)).toStrictEqual({
      failures: [],
      fields: ["Priority=High"],
      labels: ["testing"],
      milestone: 2,
      missing: [],
      model: MODEL,
      modelInvoked: true,
      modelReason: undefined,
      rejected: [],
      status: "completed",
      type: "Feature",
      unavailable: [],
    });
  });

  it("does nothing the second time an event is delivered", async () => {
    const github = setup();

    const classifier = classifierOf({
      fields: [
        { fieldId: 1, value: "High" },
        { fieldId: 2, value: "A note" },
      ],
    });

    const run = () =>
      completeIssueMetadata({
        ...options,
        classifier,
        octokit: github.octokit,
      });

    await run();

    const { length } = github.writes;

    await expect(run()).resolves.toStrictEqual({
      reason: "nothing is missing",
      status: "left",
    });
    expect(classifier).toHaveBeenCalledOnce();
    expect(github.writes).toHaveLength(length);
  });

  it("writes each kind once when two deliveries run at once", async () => {
    const github = setup();

    const run = (proposal: Parameters<typeof classifierOf>[0]) =>
      completeIssueMetadata({
        ...options,
        classifier: classifierOf(proposal),
        octokit: github.octokit,
      });

    // The second run answers, and writes, while the first waits for its model.
    const second = Promise.withResolvers<true>();

    const first = completeIssueMetadata({
      ...options,
      classifier: async (request) => {
        await second.promise;

        return classifierOf()(request);
      },
      octokit: github.octokit,
    });

    await run({ labels: ["security"], milestone: 1, type: "Bug" });
    second.resolve(true);
    await first;

    expect(stored(github)).toStrictEqual({
      fields: ["High"],
      labels: ["security"],
      milestone: 1,
      type: "Bug",
    });
    expect(github.writes).toHaveLength(4);
  });

  it("leaves a complete issue alone, with falsy values", async () => {
    const github = setup({ issues: [storedIssue(COMPLETE)] });
    const classifier = classifierOf();

    await expect(
      completeIssueMetadata({ ...options, classifier, octokit: github.octokit })
    ).resolves.toStrictEqual({ reason: "nothing is missing", status: "left" });
    expect(classifier).not.toHaveBeenCalled();
    expect(github.writes).toStrictEqual([]);
  });

  it("assigns the only open milestone without a model", async () => {
    const github = setup({
      issues: [storedIssue({ ...COMPLETE, milestone: null })],
      milestones: [V2],
    });

    const classifier = classifierOf();

    const result = await completeIssueMetadata({
      ...options,
      classifier,
      octokit: github.octokit,
    });

    expect(result).toMatchObject({
      modelInvoked: false,
      status: "completed",
    });
    expect(stored(github).milestone).toBe(2);
    expect(classifier).not.toHaveBeenCalled();
    expect(github.writes).toStrictEqual([`PATCH ${ISSUE}`]);
  });

  it("assigns no milestone where none is open", async () => {
    const github = setup({ milestones: [] });
    const classifier = classifierOf({ milestone: undefined });

    await expect(
      completeIssueMetadata({ ...options, classifier, octokit: github.octokit })
    ).resolves.toMatchObject({ missing: [], status: "completed" });
    expect(classifier.mock.calls[0]?.[0].questions.milestones).toStrictEqual(
      []
    );
    expect(stored(github).milestone).toBeUndefined();
  });

  it("keeps what someone set while the model answered", async () => {
    const github = setup();
    const [issue] = github.issues;

    const classifier = classifierOf({}, () => {
      Object.assign(issue ?? {}, COMPLETE);
    });

    const result = await completeIssueMetadata({
      ...options,
      classifier,
      octokit: github.octokit,
    });

    expect(stored(github)).toStrictEqual({
      fields: [0, ""],
      labels: ["security"],
      milestone: 1,
      type: "Bug",
    });
    expect(result).toMatchObject({ missing: [], status: "completed" });
    expect(github.writes).toStrictEqual([]);
  });

  it("writes nothing to an issue closed while the model answered", async () => {
    const github = setup();
    const [issue] = github.issues;

    const classifier = classifierOf({}, () => {
      Object.assign(issue ?? {}, { state: "closed" });
    });

    await expect(
      completeIssueMetadata({ ...options, classifier, octokit: github.octokit })
    ).resolves.toMatchObject({ status: "incomplete" });
    expect(github.writes).toStrictEqual([]);
  });

  it("refuses a milestone closed while the model answered", async () => {
    const github = setup({
      milestones: [V1, V2, { ...V2, number: 3, title: "v3" }],
    });

    const classifier = classifierOf({}, () => {
      github.definitions.milestones.splice(1, 1);
    });

    await expect(
      completeIssueMetadata({ ...options, classifier, octokit: github.octokit })
    ).resolves.toMatchObject({
      missing: ["milestone"],
      rejected: ["milestone"],
      status: "incomplete",
    });
    expect(stored(github)).toMatchObject({
      milestone: undefined,
      type: "Feature",
    });
  });

  it("does not write invalid answers", async () => {
    const github = setup();

    await expect(
      completeIssueMetadata({
        ...options,
        classifier: classifierOf({
          fields: [{ fieldId: 1, value: "Urgent" }],
          labels: ["waiting-for-release"],
          milestone: undefined,
          type: "Epic",
        }),
        octokit: github.octokit,
      })
    ).resolves.toMatchObject({
      missing: ["type", "milestone", "field:Priority"],
      rejected: ["type", "field:Priority", "label:waiting-for-release"],
      status: "incomplete",
    });
    expect(github.writes).toStrictEqual([]);
  });

  it("writes only what the rules decide when the model fails", async () => {
    const github = setup({ milestones: [V1] });
    const log = vi.fn<Log>();

    const result = await completeIssueMetadata({
      ...options,
      classifier: () => Promise.reject(new Error("No object generated")),
      octokit: github.octokit,
    });

    expect(stored(github)).toStrictEqual({
      fields: [],
      labels: [],
      milestone: 1,
      type: undefined,
    });

    logCompleteIssueMetadataResult(log, result);

    expect(log).toHaveBeenCalledExactlyOnceWith(
      "error",
      "Issue metadata completion failed",
      expect.objectContaining({
        missing: ["type", "field:Priority"],
        modelInvoked: true,
        modelReason: "No object generated",
        status: "incomplete",
      })
    );
  });

  it("writes the rest when one write fails, and completes it later", async () => {
    const forbidden = [`POST ${ISSUE}/issue-field-values`];
    const github = setup({ forbidden });

    const result = await completeIssueMetadata({
      ...options,
      classifier: classifierOf(),
      octokit: github.octokit,
    });

    expect(stored(github)).toStrictEqual({
      fields: [],
      labels: ["testing"],
      milestone: 2,
      type: "Feature",
    });
    expect(summarizeCompleteIssueMetadataResult(result)).toMatchObject({
      failures: [expect.stringMatching(/^fields: Forbidden.*\(403\)$/u)],
      missing: ["field:Priority"],
      status: "incomplete",
    });

    forbidden.pop();

    const classifier = classifierOf();

    await expect(
      completeIssueMetadata({
        ...options,
        askOptional: false,
        classifier,
        octokit: github.octokit,
      })
    ).resolves.toMatchObject({ status: "completed" });
    expect(stored(github).fields).toStrictEqual(["High"]);
    expect(classifier.mock.calls[0]?.[0].questions).toMatchObject({
      milestones: [],
      types: [],
    });
  });

  it("leaves the fields of a type whose write failed", async () => {
    const github = setup({
      forbidden: [`PATCH ${ISSUE}`],
      issues: [storedIssue({ milestone: { number: 1, title: "v1" } })],
      pinnedToTypes: ["Feature"],
    });

    await expect(
      completeIssueMetadata({
        ...options,
        classifier: classifierOf(),
        octokit: github.octokit,
      })
    ).resolves.toMatchObject({ missing: ["type"], status: "incomplete" });
    expect(stored(github)).toStrictEqual({
      fields: [],
      labels: ["testing"],
      milestone: 1,
      type: undefined,
    });
  });

  it("completes the rest where the App cannot read the fields", async () => {
    const github = setup({ forbidden: ["GET /orgs/publira/issue-fields"] });

    await expect(
      completeIssueMetadata({
        ...options,
        classifier: classifierOf({ fields: [] }),
        octokit: github.octokit,
      })
    ).resolves.toMatchObject({
      status: "completed",
      unavailable: ["fields"],
    });
    expect(stored(github)).toMatchObject({ milestone: 2, type: "Feature" });
  });

  it("asks for optional metadata alone only when told to", async () => {
    const github = setup({
      issues: [storedIssue({ ...COMPLETE, labels: [] })],
    });

    const classifier = classifierOf({ fields: [], labels: [] });

    const run = (askOptional: boolean) =>
      completeIssueMetadata({
        ...options,
        askOptional,
        classifier,
        octokit: github.octokit,
      });

    await expect(run(false)).resolves.toMatchObject({ status: "left" });
    expect(classifier).not.toHaveBeenCalled();

    await expect(run(true)).resolves.toMatchObject({ status: "completed" });
    expect(classifier).toHaveBeenCalledOnce();
    expect(github.writes).toStrictEqual([]);
  });

  it("writes nothing in a dry run", async () => {
    const github = setup();

    const result = await completeIssueMetadata({
      ...options,
      classifier: classifierOf({
        fields: [
          { fieldId: 1, value: "High" },
          { fieldId: 2, value: "Quotes the secret body" },
        ],
      }),
      dryRun: true,
      octokit: github.octokit,
    });

    const logged = summarizeCompleteIssueMetadataResult(result);

    expect(logged).toMatchObject({
      fields: ["Priority=High", "Notes"],
      labels: ["testing"],
      milestone: 2,
      status: "planned",
      type: "Feature",
    });
    expect(JSON.stringify(logged)).not.toContain("secret");
    expect(github.writes).toStrictEqual([]);
  });

  it.each([
    ["it is closed", [storedIssue({ state: "closed" })]],
    ["it is deleted or transferred", []],
  ])("leaves an issue when %s", async (reason, issues) => {
    const github = setup({ issues });

    await expect(
      completeIssueMetadata({
        ...options,
        classifier: classifierOf(),
        octokit: github.octokit,
      })
    ).resolves.toStrictEqual({ status: "left", reason });
  });
});

describe(completeIssueMetadataEverywhere, () => {
  const RUN = 80_000;
  const slot = RUN * RECONCILIATION_INTERVAL_MS;
  const start = slot + 15 * 60_000;
  const at = (offset: number) => new Date(slot + offset).toISOString();
  const OLD = at(-10 * RECONCILIATION_INTERVAL_MS);

  const reconcile = async (
    github: ReturnType<typeof setup>,
    overrides: Partial<
      Parameters<typeof completeIssueMetadataEverywhere>[0]
    > = {}
  ) => {
    const app: GitHubApp = {
      getBotLogin: () => Promise.resolve("chachamaru-bot[bot]"),
      getInstallationOctokit: () => Promise.resolve(github.octokit),
      getRepositoryOctokit: () => Promise.resolve(github.octokit),
      octokit: github.octokit,
    };

    const job = vi.fn<typeof completeIssueMetadata>(() =>
      Promise.resolve({ reason: "nothing is missing", status: "left" })
    );

    const log = vi.fn<Log>();

    await completeIssueMetadataEverywhere({
      classifier: classifierOf(),
      deadline: start + 800_000,
      now: () => start,
      app,
      job,
      log,
      ...overrides,
    });

    return {
      asked: job.mock.calls.map(([{ askOptional, issueNumber }]) => [
        issueNumber,
        askOptional,
      ]),
      job,
      log,
    };
  };

  it("evaluates old issues for required metadata, and recent ones for all", async () => {
    const github = setup({
      issues: [
        storedIssue({ created_at: OLD, number: 1 }),
        // Only optional metadata is missing, and stays so.
        storedIssue({ ...COMPLETE, created_at: OLD, labels: [], number: 2 }),
        storedIssue({
          ...COMPLETE,
          created_at: at(-1000),
          labels: [],
          number: 3,
        }),
        storedIssue({ ...COMPLETE, created_at: at(-1000), number: 4 }),
        // Its webhook delivery may still be running.
        storedIssue({ created_at: at(1000), number: 5 }),
      ],
    });

    const { asked, log } = await reconcile(github);

    expect(asked).toStrictEqual([
      [3, true],
      [1, false],
    ]);
    expect(log).toHaveBeenLastCalledWith(
      "info",
      "Issue metadata reconciled",
      expect.objectContaining({ candidates: 2, evaluated: 2 })
    );
  });

  it("reaches every issue when the deadline cuts each run short", async () => {
    const github = setup({
      issues: [1, 2, 3, 4, 5].map((number) =>
        storedIssue({ created_at: OLD, number })
      ),
    });

    const first: unknown[] = [];

    for (const position of [0, 1, 2, 3, 4]) {
      let time = start;

      const job = vi.fn<typeof completeIssueMetadata>(() => {
        time += 700_000;

        return Promise.resolve({ reason: "", status: "left" });
      });

      // oxlint-disable-next-line no-await-in-loop -- the runs follow each other
      await reconcile(github, {
        now: () => time,
        random: () => position,
        job,
      });

      expect(job).toHaveBeenCalledOnce();

      first.push(job.mock.calls[0]?.[0].issueNumber);
    }

    expect(first).toStrictEqual([1, 2, 3, 4, 5]);
  });

  it("evaluates no more issues than the limit", async () => {
    const github = setup({
      issues: [1, 2, 3].map((number) =>
        storedIssue({ created_at: OLD, number })
      ),
    });

    const { asked } = await reconcile(github, { limit: 2, random: () => 2 });

    expect(asked.map(([number]) => number)).toStrictEqual([3, 1]);
  });

  it("starts no evaluation that may outlast the function", async () => {
    const { job, log } = await reconcile(setup(), {
      deadline: start + 60_000,
    });

    expect(job).not.toHaveBeenCalled();
    expect(log).toHaveBeenLastCalledWith(
      "info",
      "Issue metadata reconciled",
      expect.objectContaining({ evaluated: 0 })
    );
  });

  it("asks no model in a dry run", async () => {
    const github = setup({ issues: [storedIssue({ created_at: OLD })] });

    const { job } = await reconcile(github, { dryRun: true });

    expect(job).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ classifier: undefined, dryRun: true })
    );
  });

  it("goes on after an issue that fails", async () => {
    const github = setup({
      issues: [1, 2].map((number) => storedIssue({ created_at: OLD, number })),
    });

    const job = vi.fn<typeof completeIssueMetadata>(() =>
      Promise.reject(new Error("Server Error"))
    );

    const { log } = await reconcile(github, { job });

    expect(job).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledWith(
      "error",
      "Issue metadata completion failed",
      expect.objectContaining({ error: "Server Error", issue: 2 })
    );
  });
});
