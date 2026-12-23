import { randomInt } from "node:crypto";

import {
  addIssueFieldValues,
  addIssueLabels,
  getIssueMetadataDefinitions,
  getIssueWithMetadata,
  listAppRepositories,
  listOpenIssuesWithMetadata,
  listRelatedIssues,
  setIssueMilestone,
  setIssueType,
} from "@publira/github";
import type {
  GitHubApp,
  InstallationRepository,
  IssueMetadataDefinitions,
  IssueWithMetadata,
  Octokit,
  RelatedIssue,
} from "@publira/github";
import {
  applyIssueMetadataChanges,
  findIssueMetadataQuestions,
  findIssueReferences,
  hasOptionalQuestions,
  hasRequiredQuestions,
  listRequiredIssueMetadataGaps,
  resolveIssueMetadata,
} from "@publira/maintenance-policies";
import type {
  IssueMetadata,
  IssueMetadataChanges,
  IssueMetadataProposal,
  IssueMetadataQuestions,
} from "@publira/maintenance-policies";

import { loggableFailure, withFields } from "#runtime/log.ts";
import type { Log, LogFields } from "#runtime/log.ts";

/** How many related issues of each kind the classifier is given at most. */
const RELATED_ISSUES_LIMIT = 5;

export interface IssueClassificationRequest {
  issue: IssueWithMetadata;
  repository: { name: string; description?: string };
  related: readonly RelatedIssue[];
  /** What to decide; it answers nothing else. */
  questions: IssueMetadataQuestions;
}

export interface IssueClassification {
  proposal: IssueMetadataProposal;
  /** The model that answered, such as `anthropic/claude-sonnet-5.5`. */
  model: string;
}

/**
 * Proposes the metadata that needs judgment. It only answers: the job checks
 * the answers against GitHub's definitions and writes them.
 */
export type IssueClassifier = (
  request: IssueClassificationRequest
) => Promise<IssueClassification>;

/** A kind of metadata, each written by a request of its own. */
type MetadataKind = "fields" | "labels" | "milestone" | "type";

interface MetadataFailure {
  kind: MetadataKind;
  error: string;
  status?: number;
}

export type CompleteIssueMetadataResult =
  | { status: "left"; reason: string }
  | {
      /**
       * `completed` when the issue has all the metadata it has to have,
       * `incomplete` when some is still missing, and `planned` in a dry run.
       */
      status: "completed" | "incomplete" | "planned";
      /** What was written, or would be in a dry run. */
      changes: IssueMetadataChanges;
      /** The metadata the issue has to have and still does not. */
      missing: string[];
      /** What of the model's answers was invalid. */
      rejected: string[];
      /** The definitions the App cannot read. */
      unavailable: string[];
      failures: MetadataFailure[];
      modelInvoked: boolean;
      model?: string;
      /** Why the model was not asked, or gave no answer to use. */
      modelReason?: string;
      /** Whether asking the model failed, or a read right before or after it. */
      modelFailed: boolean;
    };

export interface CompleteIssueMetadataOptions {
  octokit: Octokit;
  owner: string;
  repo: string;
  issueNumber: number;
  /**
   * Answers what needs judgment. Without one, only what the rules decide is
   * written.
   */
  classifier?: IssueClassifier;
  /**
   * Whether to ask the classifier for metadata that may rightly stay empty,
   * such as labels, when nothing else is missing. Nothing records that it
   * stays empty on purpose, so a run that repeats does not.
   */
  askOptional?: boolean;
  /** Decides without changing anything. */
  dryRun?: boolean;
}

/** The classifier's answers, or why there are none. */
type Answers = Pick<
  Extract<
    CompleteIssueMetadataResult,
    { status: "completed" | "incomplete" | "planned" }
  >,
  "model" | "modelFailed" | "modelInvoked" | "modelReason"
> & {
  proposal?: IssueMetadataProposal;
  /** The definitions as they are once the classifier answered. */
  vocabulary?: IssueMetadataDefinitions;
};

const notAsked = (modelReason: string): Answers => ({
  modelFailed: false,
  modelInvoked: false,
  modelReason,
});

const NO_CHANGES: IssueMetadataChanges = { fields: [], labels: [] };

const isEmpty = ({ fields, labels, milestone, type }: IssueMetadataChanges) =>
  fields.length === 0 &&
  labels.length === 0 &&
  milestone === undefined &&
  type === undefined;

/** One kind of metadata's part of the changes, and the request writing it. */
interface MetadataWrite {
  kind: MetadataKind;
  select: (changes: IssueMetadataChanges) => IssueMetadataChanges;
  write: (
    octokit: Octokit,
    issue: { owner: string; repo: string; issueNumber: number },
    changes: IssueMetadataChanges
  ) => Promise<void>;
}

// The type comes before the fields, whose applicability it decides: they are
// written for the type GitHub saved, not for the one proposed.
const WRITES: readonly MetadataWrite[] = [
  {
    kind: "milestone",
    select: ({ milestone }) => ({ ...NO_CHANGES, milestone }),
    write: async (octokit, issue, { milestone }) => {
      if (milestone !== undefined) {
        await setIssueMilestone(octokit, { ...issue, milestone });
      }
    },
  },
  {
    kind: "type",
    select: ({ type }) => ({ ...NO_CHANGES, type }),
    write: async (octokit, issue, { type }) => {
      if (type !== undefined) {
        await setIssueType(octokit, { ...issue, type });
      }
    },
  },
  {
    kind: "fields",
    select: ({ fields }) => ({ ...NO_CHANGES, fields }),
    write: (octokit, issue, { fields }) =>
      addIssueFieldValues(octokit, {
        ...issue,
        values: fields.map(({ field, value }) => ({
          fieldId: field.id,
          value,
        })),
      }),
  },
  {
    kind: "labels",
    select: ({ labels }) => ({ ...NO_CHANGES, labels }),
    write: (octokit, issue, { labels }) =>
      addIssueLabels(octokit, { ...issue, labels }),
  },
];

const mergeChanges = (
  a: IssueMetadataChanges,
  b: IssueMetadataChanges
): IssueMetadataChanges => ({
  fields: [...a.fields, ...b.fields],
  labels: [...a.labels, ...b.labels],
  milestone: a.milestone ?? b.milestone,
  type: a.type ?? b.type,
});

const unavailableDefinitions = ({
  fields,
  types,
}: IssueMetadataDefinitions) => [
  ...(types === undefined ? ["types"] : []),
  ...(fields === undefined ? ["fields"] : []),
];

/** Asks the classifier, when there is something to ask it. */
const askClassifier = async (
  {
    octokit,
    owner,
    repo,
    classifier,
    askOptional,
  }: CompleteIssueMetadataOptions,
  issue: IssueWithMetadata,
  questions: IssueMetadataQuestions
): Promise<Answers> => {
  if (
    !hasRequiredQuestions(questions) &&
    !(askOptional === true && hasOptionalQuestions(issue, questions))
  ) {
    return notAsked("nothing missing needs judgment");
  }

  if (classifier === undefined) {
    return notAsked("this run asks no model");
  }

  let modelInvoked = false;

  try {
    const [{ data: repository }, related] = await Promise.all([
      octokit.rest.repos.get({ owner, repo }),
      listRelatedIssues(octokit, {
        issueNumber: issue.issueNumber,
        limit: RELATED_ISSUES_LIMIT,
        mentions: findIssueReferences(issue.body, RELATED_ISSUES_LIMIT),
        owner,
        repo,
      }),
    ]);

    modelInvoked = true;

    const { model, proposal } = await classifier({
      repository: {
        description: repository.description ?? undefined,
        name: `${owner}/${repo}`,
      },
      issue,
      questions,
      related,
    });

    return {
      modelFailed: false,
      vocabulary: await getIssueMetadataDefinitions(octokit, { owner, repo }),
      model,
      modelInvoked,
      proposal,
    };
  } catch (error) {
    return {
      modelFailed: true,
      modelReason: loggableFailure.safeParse(error).data?.error,
      modelInvoked,
    };
  }
};

type Resolve = (
  issue: IssueMetadata,
  typeIsSettled?: boolean
) => ReturnType<typeof resolveIssueMetadata>;

interface WrittenMetadata {
  /** The issue as the writes left it. */
  issue: IssueMetadata;
  changes: IssueMetadataChanges;
  failures: MetadataFailure[];
}

/** Writes one kind of metadata, if the issue still lacks it. */
const writeKind = async (
  { octokit, owner, repo, issueNumber }: CompleteIssueMetadataOptions,
  resolve: Resolve,
  { kind, select, write }: MetadataWrite,
  before: WrittenMetadata
): Promise<WrittenMetadata> => {
  const typeIsSettled = kind === "fields";

  // Nothing of this kind to write, so the issue need not be read again.
  if (isEmpty(select(resolve(before.issue, typeIsSettled).changes))) {
    return before;
  }

  const location = { issueNumber, owner, repo };

  try {
    const issue = await getIssueWithMetadata(octokit, location);

    if (issue?.state !== "open") {
      return before;
    }

    const changes = select(resolve(issue, typeIsSettled).changes);

    await write(octokit, location, changes);

    return {
      ...before,
      changes: mergeChanges(before.changes, changes),
      issue: applyIssueMetadataChanges(issue, changes),
    };
  } catch (error) {
    const failure = loggableFailure.safeParse(error).data;

    return {
      ...before,
      failures: [
        ...before.failures,
        {
          error: failure?.error ?? "unknown error",
          status: failure?.status,
          kind,
        },
      ],
    };
  }
};

/** Works out what the writes would do, on the issue as it is now. */
const planWrites = async (
  { octokit, owner, repo, issueNumber }: CompleteIssueMetadataOptions,
  resolve: Resolve,
  before: WrittenMetadata
): Promise<WrittenMetadata> => {
  const issue = await getIssueWithMetadata(octokit, {
    issueNumber,
    owner,
    repo,
  });

  if (issue?.state !== "open") {
    return before;
  }

  const { changes } = resolve(issue);

  return {
    ...before,
    issue: applyIssueMetadataChanges(issue, changes),
    changes,
  };
};

/** Why an issue is not evaluated, if it is not. */
const findLeaveReason = (issue: IssueWithMetadata): string | undefined => {
  if (issue.isPullRequest) {
    return "it is a pull request";
  }

  return issue.state === "open" ? undefined : "it is closed";
};

/**
 * Gives an issue the type, field values, labels, and milestone it lacks, as
 * `resolveIssueMetadata` allows. What it has stays as it is.
 *
 * The rules assign a repository's only open milestone and only issue type.
 * The classifier is asked, once, for what else is missing, and only when
 * there is something to ask. Its answers are checked against the definitions
 * read again after it answered, and against the issue read again right
 * before each write, since people and integrations also classify an issue in
 * the moments after they open it. GitHub offers no write on the condition
 * that a value is still unset, so a change made between that read and the
 * write is the one that can be lost.
 *
 * Each kind is written on its own, so a failure of one leaves the others,
 * and what remains missing is reported for a later run. When the classifier
 * fails, only what the rules decide is written.
 */
export const completeIssueMetadata = async (
  options: CompleteIssueMetadataOptions
): Promise<CompleteIssueMetadataResult> => {
  const { octokit, owner, repo, issueNumber, dryRun = false } = options;

  const asked = await getIssueWithMetadata(octokit, {
    issueNumber,
    owner,
    repo,
  });

  if (asked === undefined) {
    return { reason: "it is deleted or transferred", status: "left" };
  }

  const leaveReason = findLeaveReason(asked);

  if (leaveReason !== undefined) {
    return { reason: leaveReason, status: "left" };
  }

  const defined = await getIssueMetadataDefinitions(octokit, { owner, repo });

  const {
    proposal,
    vocabulary = defined,
    ...model
  } = await askClassifier(
    options,
    asked,
    findIssueMetadataQuestions(asked, defined)
  );

  const resolve: Resolve = (issue, typeIsSettled) =>
    resolveIssueMetadata({ asked, issue, proposal, typeIsSettled, vocabulary });

  let written: WrittenMetadata = {
    changes: NO_CHANGES,
    failures: [],
    issue: asked,
  };

  if (dryRun) {
    written = await planWrites(options, resolve, written);
  } else {
    for (const kind of WRITES) {
      // oxlint-disable-next-line no-await-in-loop -- each write needs the issue as the one before left it
      written = await writeKind(options, resolve, kind, written);
    }
  }

  const { changes, failures, issue } = written;
  const missing = listRequiredIssueMetadataGaps(issue, vocabulary);
  const settled = missing.length === 0 && failures.length === 0;
  const outcome = settled ? "completed" : "incomplete";

  if (
    settled &&
    isEmpty(changes) &&
    !model.modelInvoked &&
    !model.modelFailed
  ) {
    return { reason: "nothing is missing", status: "left" };
  }

  return {
    ...model,
    rejected: resolve(asked).rejected,
    status: dryRun ? "planned" : outcome,
    unavailable: unavailableDefinitions(vocabulary),
    changes,
    failures,
    missing,
  };
};

// A value a model wrote into a text field may repeat the issue, so the log
// names the field alone.
const describeField = ({
  field,
  value,
}: IssueMetadataChanges["fields"][number]) =>
  field.dataType === "text" ? field.name : `${field.name}=${String(value)}`;

/** The fields of a result to log, without anything the issue says. */
export const summarizeCompleteIssueMetadataResult = (
  result: CompleteIssueMetadataResult
): LogFields => {
  if (result.status === "left") {
    return { modelInvoked: false, reason: result.reason, status: "left" };
  }

  const { changes } = result;

  return {
    failures: result.failures.map(
      ({ error, kind, status }) =>
        `${kind}: ${error} (${status ?? "no status"})`
    ),
    fields: changes.fields.map(describeField),
    labels: changes.labels,
    milestone: changes.milestone,
    missing: result.missing,
    model: result.model,
    modelInvoked: result.modelInvoked,
    modelReason: result.modelReason,
    rejected: result.rejected,
    status: result.status,
    type: changes.type,
    unavailable: result.unavailable,
  };
};

/** Logs a result, as an error when something failed. */
export const logCompleteIssueMetadataResult = (
  log: Log,
  result: CompleteIssueMetadataResult
): void => {
  const failed =
    result.status !== "left" &&
    (result.modelFailed || result.failures.length > 0);

  log(
    failed ? "error" : "info",
    failed ? "Issue metadata completion failed" : "Issue metadata evaluated",
    summarizeCompleteIssueMetadataResult(result)
  );
};

/** How often the reconciliation runs; its schedule's cron says the same. */
export const RECONCILIATION_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** How many issues one reconciliation evaluates at most. */
export const RECONCILIATION_LIMIT = 25;

// What one evaluation may take, most of it the model's call.
const EVALUATION_MS = 180_000;

interface Candidate {
  repository: InstallationRepository;
  issueNumber: number;
  /** Whether it was opened in the interval this run covers. */
  recent: boolean;
}

/**
 * The open issues of a repository to evaluate: those without metadata they
 * have to have, and, of those opened in the interval that ended at `until`,
 * also the ones without metadata that may stay empty. Runs at the schedule's
 * interval thus ask for the latter alone once for each issue.
 */
const findCandidates = async (
  octokit: Octokit,
  repository: InstallationRepository,
  until: number
): Promise<Candidate[]> => {
  const { owner, repo } = repository;
  const listed = await listOpenIssuesWithMetadata(octokit, { owner, repo });

  // A newer issue is left to its webhook delivery, and to the next run.
  const issues = listed.filter(({ createdAt }) => createdAt.getTime() < until);

  if (issues.length === 0) {
    return [];
  }

  const vocabulary = await getIssueMetadataDefinitions(octokit, {
    owner,
    repo,
  });

  return issues.flatMap((issue) => {
    const recent =
      issue.createdAt.getTime() >= until - RECONCILIATION_INTERVAL_MS;

    const wanted =
      listRequiredIssueMetadataGaps(issue, vocabulary).length > 0 ||
      (recent &&
        hasOptionalQuestions(
          issue,
          findIssueMetadataQuestions(issue, vocabulary)
        ));

    return wanted
      ? [{ issueNumber: issue.issueNumber, recent, repository }]
      : [];
  });
};

/**
 * Picks the candidates of a run: the recent ones, then the others from a
 * random one on. Nothing records where the run before stopped, which the
 * function's deadline may have decided rather than the limit. A random start
 * gives every issue its turn, so ones that fail every time do not keep the
 * others from being evaluated.
 */
const pickCandidates = (
  candidates: readonly Candidate[],
  limit: number,
  random: (max: number) => number
): Candidate[] => {
  const recent = candidates.filter((candidate) => candidate.recent);
  const others = candidates.filter((candidate) => !candidate.recent);
  const start = others.length === 0 ? 0 : random(others.length);

  return [...recent, ...others.slice(start), ...others.slice(0, start)].slice(
    0,
    limit
  );
};

export interface CompleteIssueMetadataEverywhereOptions {
  app: GitHubApp;
  classifier: IssueClassifier;
  log: Log;
  /**
   * When the function running it is stopped, in milliseconds since the
   * epoch. No evaluation starts that might not end by then.
   */
  deadline: number;
  /**
   * Decides without changing anything, and without the classifier, whose
   * answers nothing would keep from being asked for again at the next run.
   */
  dryRun?: boolean;
  limit?: number;
  now?: () => number;
  /** Returns a whole number below `max`; tests pass their own. */
  random?: (max: number) => number;
  /** Replaced in tests. */
  job?: typeof completeIssueMetadata;
}

/**
 * Runs {@link completeIssueMetadata} on the open issues with missing metadata
 * in every unarchived repository the App is installed on, at most `limit` of
 * them: the ones whose webhook delivery was missed or failed, and the ones
 * from before the bot completed metadata. A repository or an issue that fails
 * is logged, and the others still run.
 */
export const completeIssueMetadataEverywhere = async ({
  app,
  classifier,
  log,
  deadline,
  dryRun = false,
  limit = RECONCILIATION_LIMIT,
  now = Date.now,
  random = randomInt,
  job = completeIssueMetadata,
}: CompleteIssueMetadataEverywhereOptions): Promise<void> => {
  const until =
    Math.floor(now() / RECONCILIATION_INTERVAL_MS) * RECONCILIATION_INTERVAL_MS;

  const repositories = await listAppRepositories(app);

  const logFor = ({ installationId, owner, repo }: InstallationRepository) =>
    withFields(log, {
      installation: installationId,
      job: "complete-issue-metadata",
      dryRun,
      owner,
      repo,
    });

  const found = await Promise.all(
    repositories
      .filter(({ archived }) => !archived)
      .map(async (repository) => {
        try {
          return await findCandidates(
            await app.getInstallationOctokit(repository.installationId),
            repository,
            until
          );
        } catch (error) {
          logFor(repository)("error", "Issues without metadata not listed", {
            ...loggableFailure.safeParse(error).data,
            modelInvoked: false,
          });

          return [];
        }
      })
  );

  const candidates = found.flat();
  let evaluated = 0;

  for (const candidate of pickCandidates(candidates, limit, random)) {
    if (now() + EVALUATION_MS > deadline) {
      break;
    }

    const { issueNumber, recent, repository } = candidate;
    const { installationId, owner, repo } = repository;
    const issueLog = withFields(logFor(repository), { issue: issueNumber });

    evaluated += 1;

    try {
      logCompleteIssueMetadataResult(
        issueLog,
        // oxlint-disable-next-line no-await-in-loop -- one model call and one write at a time
        await job({
          askOptional: recent,
          classifier: dryRun ? undefined : classifier,
          // oxlint-disable-next-line no-await-in-loop -- the App keeps the token of an installation
          octokit: await app.getInstallationOctokit(installationId),
          dryRun,
          issueNumber,
          owner,
          repo,
        })
      );
    } catch (error) {
      issueLog(
        "error",
        "Issue metadata completion failed",
        loggableFailure.safeParse(error).data
      );
    }
  }

  log("info", "Issue metadata reconciled", {
    candidates: candidates.length,
    job: "complete-issue-metadata",
    dryRun,
    evaluated,
  });
};
