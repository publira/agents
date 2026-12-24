import { z } from "zod";

import { AI_ASSISTED_LABEL } from "./agent-assistance.ts";
import { WAITING_FOR_RELEASE_LABEL } from "./waiting-for-release.ts";

/** An issue's metadata as it is now. */
export interface IssueMetadata {
  /** The name of its issue type. */
  type?: string;
  /**
   * The fields that have a value. Only their presence counts, so a value such
   * as `0` is kept like any other.
   */
  fieldValues: readonly { fieldId: number }[];
  labels: readonly string[];
  milestone?: { number: number };
}

export interface IssueMetadataOption {
  name: string;
  description?: string;
}

export interface IssueMetadataField extends IssueMetadataOption {
  id: number;
  dataType: "date" | "multi_select" | "number" | "single_select" | "text";
  /** The options of a select field, empty for the others. */
  options: readonly IssueMetadataOption[];
  /** The issue types the organization pins the field to, by name. */
  pinnedToTypes: readonly string[];
  /** Whether the organization pins the field to issues without a type. */
  pinnedWithoutType: boolean;
}

export interface IssueMetadataMilestone {
  number: number;
  title: string;
  description?: string;
  dueOn?: string;
}

/** What GitHub defines for the issue's repository. */
export interface IssueMetadataVocabulary {
  /** The enabled issue types; `undefined` when they cannot be read. */
  types?: readonly IssueMetadataOption[];
  /** The issue fields; `undefined` when they cannot be read. */
  fields?: readonly IssueMetadataField[];
  labels: readonly IssueMetadataOption[];
  /** The open milestones. */
  milestones: readonly IssueMetadataMilestone[];
}

/** A field to ask for, and when it applies. */
export interface IssueFieldQuestion {
  field: IssueMetadataField;
  /**
   * Whether an answer has to give a value: the field is a single select that
   * applies whichever type the issue gets.
   */
  required: boolean;
  /**
   * The types the field applies to, when it does not apply to every type the
   * issue may get.
   */
  onlyForTypes?: readonly string[];
}

/** What only judgment can decide. An empty list asks nothing. */
export interface IssueMetadataQuestions {
  types: readonly IssueMetadataOption[];
  fields: readonly IssueFieldQuestion[];
  labels: readonly IssueMetadataOption[];
  milestones: readonly IssueMetadataMilestone[];
}

export type IssueFieldAnswer = number | string | string[];

/** Proposed answers, not checked yet. */
export interface IssueMetadataProposal {
  type?: string;
  fields: readonly { fieldId: number; value: IssueFieldAnswer }[];
  labels: readonly string[];
  milestone?: number;
}

export interface IssueMetadataChanges {
  type?: string;
  fields: { field: IssueMetadataField; value: IssueFieldAnswer }[];
  labels: string[];
  milestone?: number;
}

export interface IssueMetadataResolution {
  changes: IssueMetadataChanges;
  /** What of the proposal is invalid and was left out, such as `type`. */
  rejected: string[];
}

// Labels a maintenance job of the bot adds, removes, or acts on. A new job
// that uses a label adds it here. The `size/*` labels are left out below by
// their prefix.
const JOB_LABELS = new Set([AI_ASSISTED_LABEL, WAITING_FOR_RELEASE_LABEL]);

// Names of labels that say what has been decided about an issue, or what it
// waits for, rather than what it is about.
const DECISION_LABELS = new Set([
  "duplicate",
  "good-first-issue",
  "help-wanted",
  "invalid",
  "wontfix",
]);

// How a label starts that names a workflow or triage state, or instructs an
// automation, such as `blocked-external`, `needs-triage`, `status: ready`, or
// `skip-changelog`.
const WORKFLOW_PREFIXES = [
  "auto-merge",
  "automerge",
  "autorelease",
  "awaiting",
  "backport",
  "blocked",
  "do-not",
  "ignore",
  "in-progress",
  "in-review",
  "keep-open",
  "merge",
  "need",
  "needs",
  "no",
  "on-hold",
  "pending",
  "ready",
  "release",
  "renovate",
  "review",
  "run",
  "size",
  "skip",
  "stale",
  "state",
  "status",
  "triage",
  "triaged",
  "waiting",
  "wip",
];

/**
 * Whether judgment may add a label: it describes what an issue is about, and
 * neither drives a maintenance job nor names a state or a decision.
 */
export const isDescriptiveLabel = (name: string): boolean => {
  const normalized = name
    .toLowerCase()
    .replaceAll(/[^\p{L}\p{N}]+/gu, "-")
    .replaceAll(/^-|-$/gu, "");

  return !(
    JOB_LABELS.has(normalized) ||
    DECISION_LABELS.has(normalized) ||
    WORKFLOW_PREFIXES.some((prefix) =>
      `${normalized}-`.startsWith(`${prefix}-`)
    )
  );
};

/**
 * Whether a field applies to issues of a type, or without one. An
 * organization pins a field to the types it is meant for; one it pins nowhere
 * applies to every issue.
 */
const appliesTo = (field: IssueMetadataField, type: string | undefined) => {
  if (field.pinnedToTypes.length === 0 && !field.pinnedWithoutType) {
    return true;
  }

  return type === undefined
    ? field.pinnedWithoutType
    : field.pinnedToTypes.includes(type);
};

/** The types an issue may have once it is complete. */
const candidateTypes = (
  issue: IssueMetadata,
  { types = [] }: IssueMetadataVocabulary
): readonly (string | undefined)[] =>
  issue.type === undefined && types.length > 0
    ? types.map(({ name }) => name)
    : [issue.type];

const hasOptions = ({ dataType, options }: IssueMetadataField) =>
  options.length > 0 ||
  (dataType !== "single_select" && dataType !== "multi_select");

const fieldQuestions = (
  issue: IssueMetadata,
  vocabulary: IssueMetadataVocabulary
): IssueFieldQuestion[] => {
  const candidates = candidateTypes(issue, vocabulary);
  const filled = new Set(issue.fieldValues.map(({ fieldId }) => fieldId));

  return (vocabulary.fields ?? []).flatMap((field) => {
    const applicable = candidates.filter((type) => appliesTo(field, type));

    if (applicable.length === 0 || filled.has(field.id) || !hasOptions(field)) {
      return [];
    }

    const always = applicable.length === candidates.length;

    return [
      {
        onlyForTypes: always
          ? undefined
          : applicable.filter((type) => type !== undefined),
        required: always && field.dataType === "single_select",
        field,
      },
    ];
  });
};

// GitHub matches label names case-insensitively.
const carriesLabel = ({ labels }: IssueMetadata, name: string) =>
  labels.some((carried) => carried.toLowerCase() === name.toLowerCase());

/**
 * What of an issue's missing metadata needs judgment. A repository's only
 * type or only open milestone does not; {@link resolveIssueMetadata} assigns
 * it. The labels are the descriptive ones the issue does not carry.
 */
export const findIssueMetadataQuestions = (
  issue: IssueMetadata,
  vocabulary: IssueMetadataVocabulary
): IssueMetadataQuestions => {
  const { labels, milestones, types = [] } = vocabulary;

  return {
    fields: fieldQuestions(issue, vocabulary),
    labels: labels.filter(
      ({ name }) => isDescriptiveLabel(name) && !carriesLabel(issue, name)
    ),
    milestones:
      issue.milestone === undefined && milestones.length > 1 ? milestones : [],
    types: issue.type === undefined && types.length > 1 ? types : [],
  };
};

/**
 * Names the metadata an issue has to have and does not: a type, a milestone,
 * and a value for each single select field that applies to it, as far as
 * GitHub defines any. Labels and the other fields may rightly stay empty, so
 * they are not named, and neither is a field whose applicability waits for
 * the type.
 */
export const listRequiredIssueMetadataGaps = (
  issue: IssueMetadata,
  vocabulary: IssueMetadataVocabulary
): string[] => [
  ...(issue.type === undefined && (vocabulary.types ?? []).length > 0
    ? ["type"]
    : []),
  ...(issue.milestone === undefined && vocabulary.milestones.length > 0
    ? ["milestone"]
    : []),
  ...fieldQuestions(issue, vocabulary)
    .filter(({ required }) => required)
    .map(({ field }) => `field:${field.name}`),
];

/** Whether any question has to be answered, not only may be. */
export const hasRequiredQuestions = ({
  fields,
  milestones,
  types,
}: IssueMetadataQuestions): boolean =>
  types.length > 0 ||
  milestones.length > 0 ||
  fields.some(({ required }) => required);

/**
 * Whether metadata that may rightly stay empty is worth asking for on its
 * own: a field without a value, or labels for an issue that carries no
 * descriptive one. Nothing records that the answer was to leave them empty,
 * so ask for them alone only a bounded number of times.
 */
export const hasOptionalQuestions = (
  issue: IssueMetadata,
  { fields, labels }: IssueMetadataQuestions
): boolean =>
  fields.some(({ required }) => !required) ||
  (labels.length > 0 && !issue.labels.some(isDescriptiveLabel));

/** The longest value given to a text field. */
export const MAX_TEXT_FIELD_LENGTH = 200;

const answerSchema = ({ dataType, options }: IssueMetadataField) => {
  const option = z
    .string()
    .refine((name) => options.some((defined) => defined.name === name));

  switch (dataType) {
    case "single_select": {
      return option;
    }

    case "multi_select": {
      return z
        .array(option)
        .min(1)
        .transform((names) => [...new Set(names)]);
    }

    case "number": {
      return z.number();
    }

    case "date": {
      return z.iso.date();
    }

    default: {
      return z
        .string()
        .transform((text) => text.replaceAll(/\s+/gu, " ").trim())
        .pipe(z.string().min(1).max(MAX_TEXT_FIELD_LENGTH));
    }
  }
};

/** What to write of one kind of metadata, and what was invalid. */
interface Resolved<T> {
  value: T;
  rejected: string[];
}

const resolveType = (
  { type }: IssueMetadata,
  { types = [] }: IssueMetadataVocabulary,
  proposal: IssueMetadataProposal | undefined
): Resolved<string | undefined> => {
  if (type !== undefined || types.length === 0) {
    return { rejected: [], value: undefined };
  }

  if (types.length === 1) {
    return { rejected: [], value: types[0]?.name };
  }

  const value = types.find(({ name }) => name === proposal?.type)?.name;

  return { rejected: proposal?.type === value ? [] : ["type"], value };
};

const resolveMilestone = (
  { milestone }: IssueMetadata,
  { milestones }: IssueMetadataVocabulary,
  proposal: IssueMetadataProposal | undefined
): Resolved<number | undefined> => {
  if (milestone !== undefined || milestones.length === 0) {
    return { rejected: [], value: undefined };
  }

  if (milestones.length === 1) {
    return { rejected: [], value: milestones[0]?.number };
  }

  const value = milestones.find(
    ({ number }) => number === proposal?.milestone
  )?.number;

  return {
    rejected: proposal?.milestone === value ? [] : ["milestone"],
    value,
  };
};

const resolveFields = (
  issue: IssueMetadata,
  { fields = [] }: IssueMetadataVocabulary,
  proposal: IssueMetadataProposal | undefined
): Resolved<IssueMetadataChanges["fields"]> => {
  const seen = new Set(issue.fieldValues.map(({ fieldId }) => fieldId));
  const value: IssueMetadataChanges["fields"] = [];
  const rejected: string[] = [];

  for (const answer of proposal?.fields ?? []) {
    const field = fields.find(({ id }) => id === answer.fieldId);

    if (field === undefined) {
      rejected.push(`field:${answer.fieldId}`);
    } else if (!seen.has(field.id) && appliesTo(field, issue.type)) {
      const checked = answerSchema(field).safeParse(answer.value).data;

      if (checked === undefined) {
        rejected.push(`field:${field.name}`);
      } else {
        seen.add(field.id);
        value.push({ field, value: checked });
      }
    }
  }

  return { rejected, value };
};

const descriptiveLabels = ({ labels }: IssueMetadata) =>
  labels
    .map((name) => name.toLowerCase())
    .filter(isDescriptiveLabel)
    .toSorted()
    .join("\n");

const resolveLabels = (
  issue: IssueMetadata,
  { labels }: IssueMetadataVocabulary,
  proposal: IssueMetadataProposal | undefined,
  asked: IssueMetadata
): Resolved<string[]> => {
  const value: string[] = [];
  const rejected: string[] = [];

  // Someone, or another run, labelled the issue since it was asked about, and
  // that choice stands.
  const relabelled = descriptiveLabels(issue) !== descriptiveLabels(asked);

  for (const label of new Set(proposal?.labels)) {
    if (
      !isDescriptiveLabel(label) ||
      !labels.some(({ name }) => name === label)
    ) {
      rejected.push(`label:${label}`);
    } else if (!relabelled && !carriesLabel(issue, label)) {
      value.push(label);
    }
  }

  return { rejected, value };
};

/**
 * Decides what to write to an issue: only what it does not have, only what
 * GitHub defines now, and of the proposal only what is valid. A repository's
 * only type and only open milestone are assigned without a proposal.
 */
export const resolveIssueMetadata = ({
  issue,
  asked = issue,
  typeIsSettled = false,
  vocabulary,
  proposal,
}: {
  /** The issue as it is now. */
  issue: IssueMetadata;
  /** The issue as it was when the proposal was asked for. */
  asked?: IssueMetadata;
  /**
   * Whether the issue's type is what it will be, even when it has none, such
   * as after the write of its type failed. Which fields apply then depends on
   * that alone, and not on the type it would be given.
   */
  typeIsSettled?: boolean;
  vocabulary: IssueMetadataVocabulary;
  proposal?: IssueMetadataProposal;
}): IssueMetadataResolution => {
  const type = resolveType(issue, vocabulary, proposal);
  const milestone = resolveMilestone(issue, vocabulary, proposal);

  // Which fields apply depends on the type the issue is getting.
  const fields = resolveFields(
    typeIsSettled ? issue : { ...issue, type: issue.type ?? type.value },
    vocabulary,
    proposal
  );

  const labels = resolveLabels(issue, vocabulary, proposal, asked);

  return {
    changes: {
      fields: fields.value,
      labels: labels.value,
      milestone: milestone.value,
      type: type.value,
    },
    rejected: [
      ...type.rejected,
      ...milestone.rejected,
      ...fields.rejected,
      ...labels.rejected,
    ],
  };
};

/** The issue as it is once the changes are made. */
export const applyIssueMetadataChanges = (
  issue: IssueMetadata,
  { fields, labels, milestone, type }: IssueMetadataChanges
): IssueMetadata => ({
  fieldValues: [
    ...issue.fieldValues,
    ...fields.map(({ field }) => ({ fieldId: field.id })),
  ],
  labels: [...issue.labels, ...labels],
  milestone:
    issue.milestone ??
    (milestone === undefined ? undefined : { number: milestone }),
  type: issue.type ?? type,
});

// `#12` at the start of a word, not an anchor in a URL, another repository's
// `owner/repo#12`, or a heading.
const ISSUE_REFERENCE = /(?<![\w/&#-])#(?<number>\d{1,9})\b/gu;

/** The numbers of the issues a body mentions, the first `limit` of them. */
export const findIssueReferences = (body: string, limit: number): number[] => {
  const numbers = Array.from(body.matchAll(ISSUE_REFERENCE), (match) =>
    Number(match.groups?.number)
  );

  return [...new Set(numbers)].slice(0, limit);
};
