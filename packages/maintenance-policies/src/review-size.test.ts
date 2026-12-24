import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

import {
  countSignificantLines,
  findReviewSizeLabelRefusal,
  labelReviewSize,
  parseReviewSizeConfig,
  readReviewSizeDiff,
  REVIEW_SIZE_CONFIG_JSON_SCHEMA,
  REVIEW_SIZE_CONFIG_SCHEMA_URL,
  scoreReviewSize,
} from "./review-size.ts";

// The weights of publira/publira.
const CONFIG = `weights:
  # Lock files: written by a tool, read by nobody.
  - coefficient: 0
    paths:
      - pnpm-lock.yaml
      - mobile/pubspec.lock
      - skills-lock.json
      - .devcontainer/devcontainer-lock.json
  - coefficient: 0.2
    paths:
      - locales/*.json
      - assets/**/*.svg
      - "**/fixtures/**"
      - "**/testdata/**"
      - "**/__snapshots__/**"
      - "**/*.snap"
  - coefficient: 0.3
    paths: ["**/*.md", "**/*.mdx", "**/*.txt", LICENSE]
  - coefficient: 0.5
    paths:
      - "**/*_test.go"
      - "**/*.test.ts"
      - "**/*.test.tsx"
      - "**/*.spec.ts"
      - "**/*.spec.tsx"
      - "**/*_test.dart"
      - e2e/**
      - mobile/test/**
      - mobile/integration_test/**
  - coefficient: 0.7
    paths:
      - "**/*.yml"
      - "**/*.yaml"
      - "**/*.json"
      - "**/*.json5"
      - "**/*.toml"
      - "**/*.xml"
      - "**/*.properties"
      - "**/*.plist"
      - "**/*.xcconfig"
  - coefficient: 0.9
    paths: ["**/*.tsx"]
  - coefficient: 1.5
    paths: [proto/**, db/migrations/**, db/query/**]
`;

const weightsOf = (source: string) => {
  const parsed = parseReviewSizeConfig(source);

  if (parsed.result === "invalid") {
    throw new Error(parsed.reason);
  }

  return parsed.config.weights;
};

const weights = weightsOf(CONFIG);

const GITATTRIBUTES = [
  "# Mark generated files.",
  "",
  "**/gen/** linguist-generated",
  "**/__generated__/** linguist-generated",
  ".agents/skills/** linguist-vendored linguist-generated",
].join("\n");

const coefficientOf = (file: string, gitattributes = GITATTRIBUTES) =>
  scoreReviewSize({
    files: [{ file, significantLines: 1 }],
    gitattributes,
    weights,
  }).files[0]?.coefficient;

const diffOf = (file: string, ...changes: string[]) =>
  [
    `diff --git a/${file} b/${file}`,
    "index 1111111..2222222 100644",
    `--- a/${file}`,
    `+++ b/${file}`,
    "@@ -1,3 +1,3 @@ func main() {",
    " unchanged",
    ...changes,
    "",
  ].join("\n");

describe(parseReviewSizeConfig, () => {
  it("reads a declaration", () => {
    expect(
      parseReviewSizeConfig(
        'weights:\n  - coefficient: 0\n    paths: [pnpm-lock.yaml]\n  - coefficient: 1.5\n    paths: ["proto/**"]\n'
      )
    ).toStrictEqual({
      config: {
        weights: [
          { coefficient: 0, paths: ["pnpm-lock.yaml"] },
          { coefficient: 1.5, paths: ["proto/**"] },
        ],
      },
      result: "valid",
    });
  });

  it("reads one that leaves every file its default weight", () => {
    expect(weightsOf("weights: []")).toStrictEqual([]);
  });

  it.each([
    ["an empty file", "", ".chachamaru/review-size.yml: "],
    ["other fields", "weights: []\nthresholds: {}", "thresholds"],
    [
      "a negative coefficient",
      "weights: [{ coefficient: -1, paths: [a] }]",
      "weights[0].coefficient",
    ],
    [
      "an infinite coefficient",
      "weights: [{ coefficient: .inf, paths: [a] }]",
      "weights[0].coefficient",
    ],
    [
      "a coefficient without paths",
      "weights: [{ coefficient: 1, paths: [] }]",
      "weights[0].paths",
    ],
    ["an unquoted wildcard", "weights: [**/*.md]", "is not YAML"],
  ])("refuses %s", (_, source, reason) => {
    const parsed = parseReviewSizeConfig(source);

    expect(parsed.result === "invalid" && parsed.reason).toContain(reason);
  });

  it.each(["/pnpm-lock.yaml", "e2e/", "./a", "../a", "a//b", "a**", "**.md"])(
    "refuses the path %s",
    (path) => {
      expect(
        parseReviewSizeConfig(
          JSON.stringify({ weights: [{ coefficient: 1, paths: [path] }] })
        )
      ).toMatchObject({ result: "invalid" });
    }
  );
});

describe("the JSON Schema", () => {
  // Strict mode also refuses a keyword the schema should not carry.
  const validate = new Ajv2020({ allErrors: true, strict: true }).compile(
    REVIEW_SIZE_CONFIG_JSON_SCHEMA
  );

  it("is identified by the URL it is served at", () => {
    expect(REVIEW_SIZE_CONFIG_JSON_SCHEMA.$id).toBe(
      REVIEW_SIZE_CONFIG_SCHEMA_URL
    );
  });

  it("accepts a declaration", () => {
    expect(validate(parse(CONFIG))).toBeTruthy();
  });

  it.each([
    ["no weights", {}],
    ["another field", { labels: {}, weights: [] }],
    ["a missing coefficient", { weights: [{ paths: ["a"] }] }],
    ["a negative one", { weights: [{ coefficient: -1, paths: ["a"] }] }],
    ["no paths", { weights: [{ coefficient: 1, paths: [] }] }],
  ])("refuses %s", (_, declaration) => {
    expect(validate(declaration)).toBeFalsy();
  });

  // A change that makes a valid declaration invalid needs a new major
  // version, at a URL of its own, rather than a new snapshot.
  it("matches the published v1", async () => {
    await expect(
      `${JSON.stringify(REVIEW_SIZE_CONFIG_JSON_SCHEMA, null, 2)}\n`
    ).toMatchFileSnapshot("__snapshots__/review-size-v1.json");
  });
});

describe(countSignificantLines, () => {
  it.each([
    "",
    "    ",
    "{",
    "  });",
    "],",
    ";",
    "</Card>",
    "  <Separator />",
    "<CardHeader>",
    "<>",
    "</>",
    "<Card.Header>",
    "  />",
    "  >",
  ])("skips a line that is only %o", (line) => {
    expect(countSignificantLines(`@@ -1 +1 @@\n+${line}\n-${line}`)).toBe(0);
  });

  it.each([
    '<Card className="p-4">',
    "<CardTitle>{title}</CardTitle>",
    "  const total = a + b;",
    "-- a SQL comment",
    "++ counter;",
  ])("counts %o, added or removed", (line) => {
    expect(countSignificantLines(`@@ -1 +1 @@\n+${line}\n-${line}`)).toBe(2);
  });

  it("skips context, hunk headers, and the end-of-file marker", () => {
    expect(
      countSignificantLines(
        "@@ -1,2 +1,2 @@ const a = 1;\n const b = 2;\n-const c = 3;\n\\ No newline at end of file\n"
      )
    ).toBe(1);
  });
});

describe(readReviewSizeDiff, () => {
  it("counts each file's lines", () => {
    expect(
      readReviewSizeDiff(
        diffOf("a.go", "-const a = 1", "+const a = 2", "+}") +
          diffOf("b/c.go", "+const c = 3")
      )
    ).toStrictEqual([
      { file: "a.go", significantLines: 2 },
      { file: "b/c.go", significantLines: 1 },
    ]);
  });

  it("does not take a changed line for a header", () => {
    expect(
      readReviewSizeDiff(
        diffOf(
          "db/query/episode.sql",
          "--- name: GetEpisode :one",
          "+++ name: FindEpisode :one"
        )
      )
    ).toStrictEqual([{ file: "db/query/episode.sql", significantLines: 2 }]);
  });

  it("does not split a line at a separator within it", () => {
    expect(
      readReviewSizeDiff(
        diffOf("a.ts", "+one\rdiff --git a/b b/b", "+two\u2028diff --git a b")
      )
    ).toStrictEqual([{ file: "a.ts", significantLines: 2 }]);
  });

  it("names a deleted file by the path it had, and an added one by its own", () => {
    expect(
      readReviewSizeDiff(
        [
          "diff --git a/old.ts b/old.ts",
          "deleted file mode 100644",
          "--- a/old.ts",
          "+++ /dev/null",
          "@@ -1 +0,0 @@",
          "-export const gone = true;",
          "diff --git a/new.ts b/new.ts",
          "new file mode 100644",
          "--- /dev/null",
          "+++ b/new.ts",
          "@@ -0,0 +1 @@",
          "+export const here = true;",
          "",
        ].join("\n")
      )
    ).toStrictEqual([
      { file: "old.ts", significantLines: 1 },
      { file: "new.ts", significantLines: 1 },
    ]);
  });

  it.each([
    [
      "a path outside ASCII",
      String.raw`"b/docs/\346\274\253\347\224\273.md"`,
      "docs/漫画.md",
    ],
    ["a quoted path", String.raw`"b/a\"b\\c\td.md"`, 'a"b\\c\td.md'],
    ["a path with a space", "b/release notes.md\t", "release notes.md"],
  ])("reads %s", (_, header, file) => {
    expect(
      readReviewSizeDiff(
        `diff --git x y\n--- /dev/null\n+++ ${header}\n@@ -0,0 +1 @@\n+text\n`
      )
    ).toStrictEqual([{ file, significantLines: 1 }]);
  });

  it("leaves out a file without hunks", () => {
    expect(
      readReviewSizeDiff(
        [
          "diff --git a/a.ts b/b.ts",
          "similarity index 100%",
          "rename from a.ts",
          "rename to b.ts",
          "diff --git a/a.png b/a.png",
          "Binary files a/a.png and b/a.png differ",
          "",
        ].join("\n")
      )
    ).toStrictEqual([]);
  });

  it("reads an empty diff as no change", () => {
    expect(readReviewSizeDiff("\n")).toStrictEqual([]);
  });

  it.each([
    ["other text", "not a diff"],
    ["a colored diff", `\u001B[1m${diffOf("a.ts", "+one")}`],
    ["a merge's combined diff", "diff --cc a.ts\n@@@ -1 -1 +1 @@@\n++one\n"],
  ])("refuses %s", (_, text) => {
    expect(readReviewSizeDiff(text)).toBeUndefined();
  });
});

describe(labelReviewSize, () => {
  it.each([
    [0, "size/xs"],
    [60, "size/xs"],
    [60.1, "size/s"],
    [200, "size/s"],
    [200.1, "size/m"],
    [600, "size/m"],
    [600.1, "size/l"],
    [1600, "size/l"],
    [1600.1, "size/xl"],
  ])("labels %d as %s", (score, label) => {
    expect(labelReviewSize(score)).toBe(label);
  });
});

describe(scoreReviewSize, () => {
  it.each([
    ["server/internal/proto/gen/publira/v1/catalog.pb.go", 0],
    ["packages/i18n/src/__generated__/locale-registry.ts", 0],
    [".agents/skills/example/SKILL.md", 0],
    ["pnpm-lock.yaml", 0],
    ["mobile/pubspec.lock", 0],
    ["skills-lock.json", 0],
    [".devcontainer/devcontainer-lock.json", 0],
    ["locales/ja.json", 0.2],
    ["e2e/fixtures/eye-catch/og-1200x630.jpg", 0.2],
    ["assets/seeds/episode-page/page-01.svg", 0.2],
    ["assets/images.json", 0.7],
    ["AGENTS.md", 0.3],
    ["e2e/README.md", 0.3],
    ["server/internal/auth/session_test.go", 0.5],
    ["apps/web-admin/src/lib/form.test.ts", 0.5],
    ["apps/web-admin/src/form.test.tsx", 0.5],
    ["e2e/tests/reader.spec.ts", 0.5],
    ["mobile/test/widget_test.dart", 0.5],
    [".github/workflows/ci.yml", 0.7],
    ["apps/web-storefront/src/app/page.tsx", 0.9],
    ["server/internal/auth/session.go", 1],
    ["mobile/lib/main.dart", 1],
    ["scripts/storage-init.sh", 1],
    ["docs/locales/ja.ts", 1],
    ["proto/publira/v1/catalog.proto", 1.5],
    ["db/migrations/20260101000000_init.up.sql", 1.5],
    ["db/query/episode.sql", 1.5],
  ])("weighs %s as %d", (file, coefficient) => {
    expect(coefficientOf(file)).toBe(coefficient);
  });

  it.each([
    ["pnpm-lock.yaml", "pnpm-lock.yaml", true],
    ["pnpm-lock.yaml", "docs/pnpm-lock.yaml", false],
    ["*.md", "README.md", true],
    ["*.md", "docs/README.md", false],
    ["**/*.md", "README.md", true],
    ["**/*.md", ".github/docs/README.md", true],
    ["e2e/**", "e2e/tests/reader.spec.ts", true],
    ["e2e/**", "apps/e2e/reader.spec.ts", false],
    ["a/**/b", "a/b", true],
    ["a/**/b", "a/x/y/b", true],
    ["**", "any/file", true],
    ["v?.sql", "v1.sql", true],
    ["v?.sql", "v10.sql", false],
    ["app/[locale]/*.ts", "app/[locale]/a.ts", true],
    ["app/[locale]/*.ts", "app/l/a.ts", false],
  ])(
    "reads the path %s against %s from the root: %s",
    (path, file, matches) => {
      expect(
        scoreReviewSize({
          files: [{ file, significantLines: 1 }],
          weights: [{ coefficient: 3, paths: [path] }],
        }).score
      ).toBe(matches ? 3 : 1);
    }
  );

  it("takes the first entry that matches", () => {
    expect(
      scoreReviewSize({
        files: [{ file: "a.test.ts", significantLines: 1 }],
        weights: [
          { coefficient: 0.5, paths: ["**/*.test.ts"] },
          { coefficient: 2, paths: ["**/*.ts"] },
        ],
      }).score
    ).toBe(0.5);
  });

  it.each([
    ["a value", "/a.go linguist-generated=true", 0],
    ["a false value", "a.go linguist-generated=false", 1],
    ["a removed attribute", "a.go -linguist-generated", 1],
    [
      "a later line",
      "*.go linguist-generated\na.go -linguist-generated text",
      1,
    ],
    [
      "a later line about another attribute",
      "*.go linguist-vendored\n* -text",
      0,
    ],
    ["another attribute", "a.go linguist-documentation", 1],
    ["a macro", "[attr]a.go linguist-generated", 1],
    ["another path", "/server/*.go linguist-generated", 1],
  ])("reads %s in .gitattributes", (_, gitattributes, coefficient) => {
    expect(coefficientOf("a.go", gitattributes)).toBe(coefficient);
  });

  it("matches a pattern without a slash in every directory", () => {
    expect(
      coefficientOf("server/db/x.pb.go", "*.pb.go linguist-generated")
    ).toBe(0);
  });

  it("sums what each file weighs", () => {
    expect(
      scoreReviewSize({
        files: [
          { file: "proto/publira/v1/catalog.proto", significantLines: 2 },
          { file: "README.md", significantLines: 1 },
        ],
        weights,
      })
    ).toStrictEqual({
      files: [
        {
          coefficient: 1.5,
          file: "proto/publira/v1/catalog.proto",
          score: 3,
          significantLines: 2,
        },
        {
          coefficient: 0.3,
          file: "README.md",
          score: 0.3,
          significantLines: 1,
        },
      ],
      label: "size/xs",
      score: 3.3,
    });
  });

  it("scores no files as nothing", () => {
    expect(scoreReviewSize({ files: [], weights })).toStrictEqual({
      files: [],
      label: "size/xs",
      score: 0,
    });
  });
});

describe(findReviewSizeLabelRefusal, () => {
  const ready = { draft: false, labels: ["documentation"], open: true };

  it("allows a label on a pull request that is ready and has none", () => {
    expect(findReviewSizeLabelRefusal(ready)).toBeUndefined();
  });

  it.each([
    [{ draft: true }, "it is a draft"],
    [{ open: false }, "it is not open"],
    [{ labels: ["size/xl"] }, "it is already labelled size/xl"],
  ])("refuses one with %o", (change, reason) => {
    expect(findReviewSizeLabelRefusal({ ...ready, ...change })).toBe(reason);
  });
});
