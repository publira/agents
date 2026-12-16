import { describe, expect, it } from "vitest";

import { listLockedPackageVersions } from "./lockfile.ts";

describe(listLockedPackageVersions, () => {
  it("lists every version of each package", () => {
    const source = `lockfileVersion: '9.0'

importers:

  .:
    devDependencies:
      oxlint:
        specifier: 1.98.0
        version: 1.98.0

packages:

  '@oxlint/binding-darwin-arm64@1.98.0':
    resolution: {integrity: sha512-a}
    cpu: [arm64]
    os: [darwin]

  '@oxlint/binding-linux-x64-gnu@1.98.0':
    resolution: {integrity: sha512-b}
    cpu: [x64]
    os: [linux]

  oxlint@1.97.0:
    resolution: {integrity: sha512-c}

  oxlint@1.98.0:
    resolution: {integrity: sha512-d}

snapshots:

  oxlint@1.98.0:
    optionalDependencies:
      '@oxlint/binding-darwin-arm64': 1.98.0
`;

    expect(listLockedPackageVersions(source)).toStrictEqual(
      new Map([
        ["@oxlint/binding-darwin-arm64", new Set(["1.98.0"])],
        ["@oxlint/binding-linux-x64-gnu", new Set(["1.98.0"])],
        ["oxlint", new Set(["1.97.0", "1.98.0"])],
      ])
    );
  });

  it("reads every document of the file", () => {
    // pnpm 11 and later write the packages that install pnpm itself first.
    const source = `---
lockfileVersion: '9.0'

importers:

  .:
    packageManagerDependencies:
      pnpm:
        specifier: 12.29.0
        version: 12.29.0

packages:

  '@pnpm/linux-x64@12.29.0':
    resolution: {integrity: sha512-a}

---
lockfileVersion: '9.0'

packages:

  oxlint@1.98.0:
    resolution: {integrity: sha512-b}
`;

    expect(listLockedPackageVersions(source)).toStrictEqual(
      new Map([
        ["@pnpm/linux-x64", new Set(["12.29.0"])],
        ["oxlint", new Set(["1.98.0"])],
      ])
    );
  });

  it("rejects a file that is not YAML", () => {
    expect(() => listLockedPackageVersions("packages: [\n")).toThrow(
      "Flow sequence in block collection"
    );
  });

  it("reads the keys of a lock file before version 9", () => {
    const source = `lockfileVersion: '6.0'

packages:

  /@next/env@16.3.8:
    resolution: {integrity: sha512-a}

  /next@16.3.8(react-dom@19.3.0)(react@19.3.0):
    resolution: {integrity: sha512-b}
`;

    expect(listLockedPackageVersions(source)).toStrictEqual(
      new Map([
        ["@next/env", new Set(["16.3.8"])],
        ["next", new Set(["16.3.8"])],
      ])
    );
  });

  it("lists nothing for a lock file without packages", () => {
    expect(
      listLockedPackageVersions("lockfileVersion: '9.0'\n\nimporters: {}\n")
    ).toStrictEqual(new Map());
    expect(listLockedPackageVersions("")).toStrictEqual(new Map());
  });
});
