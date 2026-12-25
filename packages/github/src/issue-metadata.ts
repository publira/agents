import type { Octokit } from "@octokit/rest";
import { z } from "zod";

import { graphqlRequestFailure } from "./auto-merge.ts";
import { issueLocationOf } from "./issue.ts";
import type { IssueLocation } from "./issue.ts";
import type { RepositoryName } from "./repository-name.ts";
import { requestFailure } from "./request-error.ts";

export type IssueFieldDataType =
  | "date"
  | "multi_select"
  | "number"
  | "single_select"
  | "text";

export type IssueFieldValueInput = number | string | string[];

/** The value an issue has for one of the organization's issue fields. */
export interface IssueFieldValue {
  fieldId: number;
  name: string;
  /** As text, for a reader: an option's name rather than its ID. */
  value: string;
}

/** An issue with the metadata that classifies it. */
export interface IssueWithMetadata extends IssueLocation {
  title: string;
  body: string;
  /** `open` or `closed`. */
  state: string;
  isPullRequest: boolean;
  createdAt: Date;
  /** The name of its issue type. */
  type?: string;
  /** The fields that have a value, whatever the value is. */
  fieldValues: IssueFieldValue[];
  labels: string[];
  milestone?: { number: number; title: string };
}

export interface IssueTypeDefinition {
  name: string;
  description?: string;
}

export interface IssueFieldDefinition {
  id: number;
  name: string;
  description?: string;
  dataType: IssueFieldDataType;
  /** The options of a select field, empty for the others. */
  options: { name: string; description?: string }[];
  /** The issue types the field is pinned to, by name. */
  pinnedToTypes: string[];
  /** Whether the field is pinned to issues without a type. */
  pinnedWithoutType: boolean;
}

export interface LabelDefinition {
  name: string;
  description?: string;
}

export interface MilestoneDefinition {
  number: number;
  title: string;
  description?: string;
  /** When it is due, in ISO 8601. */
  dueOn?: string;
}

/** What an issue of a repository can be classified with. */
export interface IssueMetadataDefinitions {
  /** The enabled issue types; `undefined` when the App cannot read them. */
  types?: IssueTypeDefinition[];
  /** The issue fields; `undefined` when the App cannot read them. */
  fields?: IssueFieldDefinition[];
  /** The labels that are not archived. */
  labels: LabelDefinition[];
  /** The open milestones. */
  milestones: MilestoneDefinition[];
}

const optionalText = z
  .string()
  .nullish()
  .transform((text) => (text === null || text === "" ? undefined : text));

const namedOption = z.object({ name: z.string() });

// Octokit's types do not carry issue field values yet.
const fieldValue = z
  .object({
    issue_field_id: z.number(),
    issue_field_name: z.string().optional(),
    multi_select_options: z.array(namedOption).nullish(),
    single_select_option: namedOption.nullish(),
    value: z.unknown(),
  })
  .transform((field): IssueFieldValue => {
    const {
      multi_select_options: options,
      single_select_option: option,
      value,
    } = field;

    return {
      fieldId: field.issue_field_id,
      name: field.issue_field_name ?? String(field.issue_field_id),
      value:
        option?.name ??
        options?.map(({ name }) => name).join(", ") ??
        String(value),
    };
  });

const label = z.union([
  z.string(),
  z.object({ name: z.string() }).transform(({ name }) => name),
]);

const issueResponse = z.object({
  body: z.string().nullish(),
  created_at: z.string(),
  // Absent where the answer leaves the values out, which does not tell
  // whether the issue has any.
  issue_field_values: z.array(fieldValue).optional(),
  labels: z.array(label),
  milestone: z.object({ number: z.number(), title: z.string() }).nullish(),
  number: z.number(),
  pull_request: z.looseObject({}).optional(),
  repository_url: z.string(),
  state: z.string(),
  title: z.string(),
  type: z.object({ name: z.string() }).nullish(),
});

const issueOf = (issue: z.infer<typeof issueResponse>): IssueWithMetadata => ({
  ...issueLocationOf(issue),
  body: issue.body ?? "",
  createdAt: new Date(issue.created_at),
  fieldValues: issue.issue_field_values ?? [],
  isPullRequest: issue.pull_request !== undefined,
  labels: issue.labels,
  milestone:
    issue.milestone === null || issue.milestone === undefined
      ? undefined
      : { number: issue.milestone.number, title: issue.milestone.title },
  state: issue.state,
  title: issue.title,
  type: issue.type?.name,
});

/** Reads, or returns `undefined` when GitHub answers with one of the statuses. */
const unless = async <T>(
  statuses: ReadonlySet<number>,
  read: () => Promise<T>
): Promise<T | undefined> => {
  try {
    return await read();
  } catch (error) {
    const { data } = requestFailure.safeParse(error);

    if (data !== undefined && statuses.has(data.status)) {
      return undefined;
    }

    throw error;
  }
};

// Deleted, or in a repository without issues, or not visible to the App.
const GONE = new Set([404, 410]);

/** Reads, or returns `undefined` when what is read is gone. */
export const unlessGone = <T>(read: () => Promise<T>): Promise<T | undefined> =>
  unless(GONE, read);

export const isSameRepository = (
  a: RepositoryName,
  b: RepositoryName
): boolean =>
  a.owner.toLowerCase() === b.owner.toLowerCase() &&
  a.repo.toLowerCase() === b.repo.toLowerCase();

/**
 * The issue as GitHub answered it, with its field values read on their own
 * when the answer leaves them out: a value must not read as unset.
 */
const readIssue = async (
  octokit: Octokit,
  data: z.infer<typeof issueResponse>
): Promise<IssueWithMetadata> => {
  const issue = issueOf(data);

  if (issue.isPullRequest || data.issue_field_values !== undefined) {
    return issue;
  }

  const values = await octokit.paginate(
    "GET /repos/{owner}/{repo}/issues/{issue_number}/issue-field-values",
    {
      issue_number: issue.issueNumber,
      owner: issue.owner,
      per_page: 100,
      repo: issue.repo,
    }
  );

  return { ...issue, fieldValues: z.array(fieldValue).parse(values) };
};

/**
 * Reads an issue with its type, field values, labels, and milestone, or
 * returns `undefined` when it is deleted or was transferred to another
 * repository, where GitHub redirects the request.
 */
export const getIssueWithMetadata = async (
  octokit: Octokit,
  { owner, repo, issueNumber }: IssueLocation
): Promise<IssueWithMetadata | undefined> => {
  const response = await unlessGone(() =>
    octokit.rest.issues.get({ issue_number: issueNumber, owner, repo })
  );

  if (response === undefined) {
    return undefined;
  }

  const data = issueResponse.parse(response.data);

  return data.number === issueNumber &&
    isSameRepository(issueLocationOf(data), { owner, repo })
    ? readIssue(octokit, data)
    : undefined;
};

/** Lists a repository's open issues, without its pull requests. */
export const listOpenIssuesWithMetadata = async (
  octokit: Octokit,
  { owner, repo }: RepositoryName
): Promise<IssueWithMetadata[]> => {
  const listed = await unlessGone(() =>
    octokit.paginate(octokit.rest.issues.listForRepo, {
      per_page: 100,
      state: "open",
      owner,
      repo,
    })
  );

  const issues: IssueWithMetadata[] = [];

  for (const data of z.array(issueResponse).parse(listed ?? [])) {
    if (data.pull_request === undefined) {
      // oxlint-disable-next-line no-await-in-loop -- requests nothing for an issue listed with its field values, as GitHub does
      issues.push(await readIssue(octokit, data));
    }
  }

  return issues;
};

const issueTypes = z.array(
  z.object({
    description: optionalText,
    is_enabled: z.boolean().optional(),
    name: z.string(),
  })
);

const issueFields = z.array(
  z.object({
    data_type: z.string(),
    description: optionalText,
    id: z.number(),
    name: z.string(),
    node_id: z.string(),
    options: z
      .array(z.object({ description: optionalText, name: z.string() }))
      .nullish(),
  })
);

const DATA_TYPES: ReadonlySet<string> = new Set<IssueFieldDataType>([
  "date",
  "multi_select",
  "number",
  "single_select",
  "text",
]);

const isDataType = (dataType: string): dataType is IssueFieldDataType =>
  DATA_TYPES.has(dataType);

const pinnedFields = z
  .array(z.object({ id: z.string() }).nullable())
  .nullish()
  .transform((fields) =>
    (fields ?? []).flatMap((field) => (field === null ? [] : [field.id]))
  );

const pinsResponse = z.object({
  repository: z.object({
    issueTypes: z
      .object({
        nodes: z.array(z.object({ name: z.string(), pinnedFields }).nullable()),
      })
      .nullable(),
    pinnedIssueFields: z.object({ nodes: pinnedFields }).nullable(),
  }),
});

// Which fields an organization pins to which issue types; only GraphQL tells.
const readPins = async (octokit: Octokit, { owner, repo }: RepositoryName) => {
  const { repository } = pinsResponse.parse(
    await octokit.graphql(
      `query ($owner: String!, $repo: String!) {
        repository(owner: $owner, name: $repo) {
          issueTypes(first: 100) {
            nodes {
              name
              pinnedFields { ...id }
            }
          }
          pinnedIssueFields(first: 100) { nodes { ...id } }
        }
      }
      fragment id on IssueFields { ... on Node { id } }`,
      { owner, repo }
    )
  );

  return {
    types: (repository.issueTypes?.nodes ?? []).filter((type) => type !== null),
    withoutType: repository.pinnedIssueFields?.nodes ?? [],
  };
};

// GitHub's answers to a missing permission, and for an owner that is no
// organization or has no such definitions.
const UNAVAILABLE = new Set([403, 404]);

const unlessUnavailable = async <T>(
  read: () => Promise<T>
): Promise<T | undefined> => {
  try {
    return await unless(UNAVAILABLE, read);
  } catch (error) {
    if (graphqlRequestFailure.safeParse(error).success) {
      return undefined;
    }

    throw error;
  }
};

const readFields = async (
  octokit: Octokit,
  { owner, repo }: RepositoryName
): Promise<IssueFieldDefinition[]> => {
  const fields = issueFields.parse(
    await octokit.paginate("GET /orgs/{org}/issue-fields", {
      org: owner,
      per_page: 100,
    })
  );

  if (fields.length === 0) {
    return [];
  }

  const pins = await readPins(octokit, { owner, repo });

  // A data type this does not know cannot be filled in.
  return fields.flatMap(({ data_type: dataType, node_id: nodeId, ...field }) =>
    isDataType(dataType)
      ? [
          {
            dataType,
            description: field.description,
            id: field.id,
            name: field.name,
            options: field.options ?? [],
            pinnedToTypes: pins.types
              .filter((type) => type.pinnedFields.includes(nodeId))
              .map(({ name }) => name),
            pinnedWithoutType: pins.withoutType.includes(nodeId),
          },
        ]
      : []
  );
};

const readTypes = async (
  octokit: Octokit,
  { owner, repo }: RepositoryName
): Promise<IssueTypeDefinition[]> => {
  const types = issueTypes.parse(
    await octokit.paginate("GET /repos/{owner}/{repo}/issue-types", {
      per_page: 100,
      owner,
      repo,
    })
  );

  return types
    .filter((type) => type.is_enabled !== false)
    .map(({ description, name }) => ({ description, name }));
};

// Octokit's types do not carry a label's `archived_at` yet.
const labelDefinitions = z.array(
  z.object({
    archived_at: z.string().nullish(),
    description: optionalText,
    name: z.string(),
  })
);

/**
 * Reads the issue types, issue fields, labels, and open milestones that an
 * issue of a repository can be given. The types or the fields are left out
 * when the App is not permitted to read them or the owner has none to read;
 * any other failure is thrown.
 */
export const getIssueMetadataDefinitions = async (
  octokit: Octokit,
  { owner, repo }: RepositoryName
): Promise<IssueMetadataDefinitions> => {
  const [types, fields, labels, milestones] = await Promise.all([
    unlessUnavailable(() => readTypes(octokit, { owner, repo })),
    unlessUnavailable(() => readFields(octokit, { owner, repo })),
    octokit.paginate(octokit.rest.issues.listLabelsForRepo, {
      per_page: 100,
      owner,
      repo,
    }),
    octokit.paginate(octokit.rest.issues.listMilestones, {
      per_page: 100,
      state: "open",
      owner,
      repo,
    }),
  ]);

  return {
    labels: labelDefinitions
      .parse(labels)
      .filter(({ archived_at: archivedAt }) => !archivedAt)
      .map(({ description, name }) => ({ description, name })),
    milestones: milestones.map((milestone) => ({
      description: milestone.description ?? undefined,
      dueOn: milestone.due_on ?? undefined,
      number: milestone.number,
      title: milestone.title,
    })),
    fields,
    types,
  };
};

/** How an issue relates to the one it was read for. */
export type IssueRelation =
  | "blocked-by"
  | "blocking"
  | "mentioned"
  | "parent"
  | "sub-issue";

export interface RelatedIssue {
  relation: IssueRelation;
  issue: IssueWithMetadata;
}

export interface ListRelatedIssuesOptions extends IssueLocation {
  /** Issues of the same repository that its body mentions, by number. */
  mentions: readonly number[];
  /** How many sub-issues, and of each kind of dependency, to read at most. */
  limit: number;
}

/**
 * Lists the issues related to one: its parent, sub-issues, dependencies, and
 * the ones it mentions. One in another repository is listed only when that
 * repository is public, since whoever can read the issue may not be able to
 * read a private one.
 */
export const listRelatedIssues = async (
  octokit: Octokit,
  { owner, repo, issueNumber, mentions, limit }: ListRelatedIssuesOptions
): Promise<RelatedIssue[]> => {
  const location = { issue_number: issueNumber, owner, repo };
  const page = { ...location, per_page: limit };

  const list = async (
    relation: IssueRelation,
    read: () => Promise<{ data: unknown[] }>
  ): Promise<RelatedIssue[]> => {
    const response = await unlessGone(read);

    return (response?.data ?? [])
      .slice(0, limit)
      .map((data) => ({ issue: issueOf(issueResponse.parse(data)), relation }));
  };

  const single = (
    relation: IssueRelation,
    read: () => Promise<{ data: unknown }>
  ) =>
    list(relation, async () => {
      const { data } = await read();

      return { data: [data] };
    });

  const related = await Promise.all([
    single("parent", () => octokit.rest.issues.getParent(location)),
    list("sub-issue", () => octokit.rest.issues.listSubIssues(page)),
    list("blocked-by", () =>
      octokit.rest.issues.listDependenciesBlockedBy(page)
    ),
    list("blocking", () => octokit.rest.issues.listDependenciesBlocking(page)),
    ...mentions.map((number) =>
      single("mentioned", () =>
        octokit.rest.issues.get({ issue_number: number, owner, repo })
      )
    ),
  ]);

  const visibility = new Map<string, Promise<boolean>>();

  const isPublic = (repository: RepositoryName) => {
    const name = `${repository.owner}/${repository.repo}`.toLowerCase();

    const read = async () => {
      const response = await unlessGone(() =>
        octokit.rest.repos.get({
          owner: repository.owner,
          repo: repository.repo,
        })
      );

      return response?.data.private === false;
    };

    const known = visibility.get(name) ?? read();
    visibility.set(name, known);

    return known;
  };

  const readable = await Promise.all(
    related
      .flat()
      .map(async (entry) =>
        isSameRepository(entry.issue, { owner, repo }) ||
        (await isPublic(entry.issue))
          ? [entry]
          : []
      )
  );

  return readable.flat();
};

/** Tells that GitHub answered a write without making the change. */
const notSaved = (what: string) => new Error(`GitHub did not save the ${what}`);

/** Gives an issue a type, by name, in place of the one it has. */
export const setIssueType = async (
  octokit: Octokit,
  { owner, repo, issueNumber, type }: IssueLocation & { type: string }
): Promise<void> => {
  const { data } = await octokit.rest.issues.update({
    issue_number: issueNumber,
    owner,
    repo,
    type,
  });

  // GitHub drops the change silently without the permission for it.
  if (issueOf(issueResponse.parse(data)).type !== type) {
    throw notSaved("type");
  }
};

/** Puts an issue in a milestone, by number, in place of the one it is in. */
export const setIssueMilestone = async (
  octokit: Octokit,
  { owner, repo, issueNumber, milestone }: IssueLocation & { milestone: number }
): Promise<void> => {
  const { data } = await octokit.rest.issues.update({
    issue_number: issueNumber,
    milestone,
    owner,
    repo,
  });

  if (issueOf(issueResponse.parse(data)).milestone?.number !== milestone) {
    throw notSaved("milestone");
  }
};

/**
 * Gives an issue values for fields, a select field's by the names of its
 * options, and leaves the values of its other fields as they are.
 */
export const addIssueFieldValues = async (
  octokit: Octokit,
  {
    owner,
    repo,
    issueNumber,
    values,
  }: IssueLocation & {
    values: readonly { fieldId: number; value: IssueFieldValueInput }[];
  }
): Promise<void> => {
  // GitHub takes an empty list as a request to clear every value.
  if (values.length === 0) {
    return;
  }

  const { data } = await octokit.request(
    "POST /repos/{owner}/{repo}/issues/{issue_number}/issue-field-values",
    {
      issue_field_values: values.map(({ fieldId, value }) => ({
        field_id: fieldId,
        value,
      })),
      issue_number: issueNumber,
      owner,
      repo,
    }
  );

  const saved = new Set(
    z
      .array(fieldValue)
      .parse(data)
      .map(({ fieldId }) => fieldId)
  );

  if (values.some(({ fieldId }) => !saved.has(fieldId))) {
    throw notSaved("field values");
  }
};

/** Adds labels to an issue and leaves the ones it carries as they are. */
export const addIssueLabels = async (
  octokit: Octokit,
  {
    owner,
    repo,
    issueNumber,
    labels,
  }: IssueLocation & { labels: readonly string[] }
): Promise<void> => {
  if (labels.length === 0) {
    return;
  }

  await octokit.rest.issues.addLabels({
    issue_number: issueNumber,
    labels: [...labels],
    owner,
    repo,
  });
};
