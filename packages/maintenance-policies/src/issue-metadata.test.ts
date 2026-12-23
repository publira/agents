import { describe, expect, it } from "vitest";

import {
  applyIssueMetadataChanges,
  findIssueMetadataQuestions,
  findIssueReferences,
  hasOptionalQuestions,
  hasRequiredQuestions,
  isDescriptiveLabel,
  listRequiredIssueMetadataGaps,
  resolveIssueMetadata,
} from "./issue-metadata.ts";
import type {
  IssueFieldAnswer,
  IssueMetadata,
  IssueMetadataField,
  IssueMetadataProposal,
  IssueMetadataVocabulary,
} from "./issue-metadata.ts";

const field = (
  overrides: Partial<IssueMetadataField> = {}
): IssueMetadataField => ({
  dataType: "single_select",
  id: 1,
  name: "Priority",
  options: [{ name: "High" }, { name: "Low" }],
  pinnedToTypes: [],
  pinnedWithoutType: false,
  ...overrides,
});

const targetDate = field({
  dataType: "date",
  id: 2,
  name: "Target date",
  options: [],
});

const vocabulary: IssueMetadataVocabulary = {
  fields: [field(), targetDate],
  labels: [
    { name: "security" },
    { name: "testing" },
    { name: "waiting-for-release" },
    { name: "ai-assisted" },
  ],
  milestones: [
    { number: 1, title: "v1" },
    { number: 2, title: "v2" },
  ],
  types: [{ name: "Bug" }, { name: "Feature" }],
};

const bare: IssueMetadata = { fieldValues: [], labels: [] };

const complete: IssueMetadata = {
  fieldValues: [{ fieldId: 1 }, { fieldId: 2 }],
  labels: ["security"],
  milestone: { number: 9 },
  type: "Bug",
};

const proposal: IssueMetadataProposal = {
  fields: [
    { fieldId: 1, value: "High" },
    { fieldId: 2, value: "2027-02-28" },
  ],
  labels: ["testing"],
  milestone: 2,
  type: "Feature",
};

describe(isDescriptiveLabel, () => {
  it.each([
    "accessibility",
    "breaking-change",
    "documentation",
    "epic",
    "notifications",
    "refactoring",
    "security",
  ])("accepts %s", (name) => {
    expect(isDescriptiveLabel(name)).toBeTruthy();
  });

  it.each([
    "waiting-for-release",
    "Waiting for Release",
    "ai-assisted",
    "blocked-external",
    "blocked",
    "wontfix",
    "good first issue",
    "status: ready",
    "size/XL",
    "needs-triage",
    "do not merge",
  ])("refuses %s", (name) => {
    expect(isDescriptiveLabel(name)).toBeFalsy();
  });
});

describe(findIssueMetadataQuestions, () => {
  it("asks for everything a bare issue lacks", () => {
    const questions = findIssueMetadataQuestions(bare, vocabulary);

    expect(questions).toStrictEqual({
      fields: [
        { field: field(), onlyForTypes: undefined, required: true },
        { field: targetDate, onlyForTypes: undefined, required: false },
      ],
      labels: [{ name: "security" }, { name: "testing" }],
      milestones: vocabulary.milestones,
      types: vocabulary.types,
    });
    expect(hasRequiredQuestions(questions)).toBeTruthy();
  });

  it("asks for nothing on its own once an issue is complete", () => {
    const questions = findIssueMetadataQuestions(complete, vocabulary);

    expect(hasRequiredQuestions(questions)).toBeFalsy();
    expect(hasOptionalQuestions(complete, questions)).toBeFalsy();
  });

  it("takes empty labels and optional fields as optional", () => {
    for (const issue of [
      { ...complete, labels: ["waiting-for-release"] },
      { ...complete, fieldValues: [{ fieldId: 1 }] },
    ]) {
      const questions = findIssueMetadataQuestions(issue, vocabulary);

      expect(hasRequiredQuestions(questions)).toBeFalsy();
      expect(hasOptionalQuestions(issue, questions)).toBeTruthy();
      expect(listRequiredIssueMetadataGaps(issue, vocabulary)).toStrictEqual(
        []
      );
    }
  });

  it("does not ask for the only type or the only milestone", () => {
    const questions = findIssueMetadataQuestions(bare, {
      labels: [],
      milestones: [{ number: 1, title: "v1" }],
      types: [{ name: "Task" }],
    });

    expect(hasRequiredQuestions(questions)).toBeFalsy();
  });

  it("follows the types a field is pinned to", () => {
    const pinned = field({ pinnedToTypes: ["Bug"] });
    const pinnedVocabulary = { ...vocabulary, fields: [pinned] };

    // The type is still open, so the field may not apply.
    expect(
      findIssueMetadataQuestions(bare, pinnedVocabulary).fields
    ).toStrictEqual([
      { field: pinned, onlyForTypes: ["Bug"], required: false },
    ]);
    expect(
      findIssueMetadataQuestions({ ...bare, type: "Bug" }, pinnedVocabulary)
        .fields
    ).toStrictEqual([
      { field: pinned, onlyForTypes: undefined, required: true },
    ]);
    expect(
      findIssueMetadataQuestions({ ...bare, type: "Feature" }, pinnedVocabulary)
        .fields
    ).toStrictEqual([]);
  });

  it("follows the pins of issues without a type where there are no types", () => {
    const withoutType = field({ pinnedWithoutType: true });
    const onlyBugs = field({ id: 3, pinnedToTypes: ["Bug"] });

    expect(
      findIssueMetadataQuestions(bare, {
        fields: [withoutType, onlyBugs],
        labels: [],
        milestones: [],
      }).fields.map((question) => question.field.id)
    ).toStrictEqual([1]);
  });

  it("does not ask for a select field without options", () => {
    expect(
      findIssueMetadataQuestions(bare, {
        ...vocabulary,
        fields: [field({ options: [] })],
      }).fields
    ).toStrictEqual([]);
  });
});

describe(listRequiredIssueMetadataGaps, () => {
  it("names the type, the milestone, and the select fields", () => {
    expect(listRequiredIssueMetadataGaps(bare, vocabulary)).toStrictEqual([
      "type",
      "milestone",
      "field:Priority",
    ]);
  });

  it("names nothing GitHub defines nothing for", () => {
    expect(
      listRequiredIssueMetadataGaps(bare, { labels: [], milestones: [] })
    ).toStrictEqual([]);
  });
});

/** The labels added to an issue that had others when it was asked about. */
const labelsOf = (asked: string[], now: string[]) =>
  resolveIssueMetadata({
    asked: { ...bare, labels: asked },
    issue: { ...bare, labels: now },
    proposal,
    vocabulary,
  }).changes.labels;

describe(resolveIssueMetadata, () => {
  it("accepts a valid proposal", () => {
    const { changes, rejected } = resolveIssueMetadata({
      issue: bare,
      proposal,
      vocabulary,
    });

    expect(changes).toStrictEqual({
      fields: [
        { field: field(), value: "High" },
        { field: targetDate, value: "2027-02-28" },
      ],
      labels: ["testing"],
      milestone: 2,
      type: "Feature",
    });
    expect(rejected).toStrictEqual([]);
    expect(
      listRequiredIssueMetadataGaps(
        applyIssueMetadataChanges(bare, changes),
        vocabulary
      )
    ).toStrictEqual([]);
  });

  it("changes nothing an issue already has", () => {
    expect(
      resolveIssueMetadata({
        asked: bare,
        issue: complete,
        proposal,
        vocabulary,
      }).changes
    ).toStrictEqual({
      fields: [],
      labels: [],
      milestone: undefined,
      type: undefined,
    });
  });

  it("assigns the only type and the only milestone without a proposal", () => {
    expect(
      resolveIssueMetadata({
        issue: bare,
        vocabulary: {
          labels: [],
          milestones: [{ number: 7, title: "v1" }],
          types: [{ name: "Task" }],
        },
      }).changes
    ).toStrictEqual({ fields: [], labels: [], milestone: 7, type: "Task" });
  });

  it("assigns no milestone where none is open", () => {
    expect(
      resolveIssueMetadata({
        issue: bare,
        vocabulary: { ...vocabulary, milestones: [] },
        proposal,
      }).changes.milestone
    ).toBeUndefined();
  });

  it("rejects what GitHub does not define", () => {
    const { changes, rejected } = resolveIssueMetadata({
      issue: bare,
      proposal: {
        fields: [
          { fieldId: 1, value: "Urgent" },
          { fieldId: 8, value: "High" },
        ],
        labels: ["unknown", "waiting-for-release", "testing"],
        milestone: 5,
        type: "Epic",
      },
      vocabulary,
    });

    expect(changes).toStrictEqual({
      fields: [],
      labels: ["testing"],
      milestone: undefined,
      type: undefined,
    });
    expect(rejected).toStrictEqual([
      "type",
      "milestone",
      "field:Priority",
      "field:8",
      "label:unknown",
      "label:waiting-for-release",
    ]);
  });

  it("leaves a field that does not apply to the type", () => {
    const { changes, rejected } = resolveIssueMetadata({
      issue: bare,
      vocabulary: {
        ...vocabulary,
        fields: [field({ pinnedToTypes: ["Bug"] }), targetDate],
      },
      proposal,
    });

    expect(changes.fields.map(({ field: { name } }) => name)).toStrictEqual([
      "Target date",
    ]);
    expect(rejected).toStrictEqual([]);
  });

  it("leaves the fields of a type the issue did not get", () => {
    const { changes } = resolveIssueMetadata({
      issue: bare,
      typeIsSettled: true,
      vocabulary: {
        ...vocabulary,
        fields: [field({ pinnedToTypes: ["Feature"] }), targetDate],
      },
      proposal,
    });

    expect(changes.fields.map(({ field: { name } }) => name)).toStrictEqual([
      "Target date",
    ]);
  });

  it("leaves the labels when they changed since it was asked", () => {
    expect(labelsOf([], ["security"])).toStrictEqual([]);
    expect(labelsOf(["security"], [])).toStrictEqual([]);
    expect(labelsOf(["security"], ["security"])).toStrictEqual(["testing"]);
    // A label of another job says nothing about the issue.
    expect(labelsOf([], ["waiting-for-release"])).toStrictEqual(["testing"]);
    expect(labelsOf(["Testing"], ["Testing"])).toStrictEqual([]);
  });

  it.each<[IssueMetadataField["dataType"], IssueFieldAnswer, unknown]>([
    ["date", "2027-02-28", "2027-02-28"],
    ["date", "2027-02-30", undefined],
    ["date", "next week", undefined],
    ["number", 0, 0],
    ["number", "3", undefined],
    ["number", Number.NaN, undefined],
    ["text", " two\nlines ", "two lines"],
    ["text", " ", undefined],
    ["text", "x".repeat(201), undefined],
    ["multi_select", ["High", "Low", "High"], ["High", "Low"]],
    ["multi_select", ["High", "Other"], undefined],
    ["multi_select", [], undefined],
    ["single_select", ["High"], undefined],
  ])("checks a %s value of %j", (dataType, value, expected) => {
    const { changes } = resolveIssueMetadata({
      issue: { ...complete, fieldValues: [] },
      proposal: { fields: [{ fieldId: 1, value }], labels: [] },
      vocabulary: { ...vocabulary, fields: [field({ dataType })] },
    });

    expect(changes.fields[0]?.value).toStrictEqual(expected);
  });
});

describe(findIssueReferences, () => {
  it("finds the repository's own issues, each once, up to the limit", () => {
    expect(
      findIssueReferences(
        "#1, see (#2) and #1. publira/publira#3, https://example.com/#4, #abc, #5 #6",
        3
      )
    ).toStrictEqual([1, 2, 5]);
  });
});
