import { z } from "zod";

/** What a manifest's `devEngines.packageManager` declares. */
export type DevEnginesPackageManager =
  | { kind: "absent" }
  | { kind: "malformed" }
  | { kind: "single"; name: string }
  /** A list of alternatives, any of which may run the repository. */
  | { kind: "list"; names: string[] };

/** What the bot reads of a repository's root `package.json`. */
export interface RootPackageJson {
  /** The names of its dependencies and its development dependencies. */
  dependencies: ReadonlySet<string>;
  /** The top-level field, such as `pnpm@12.10.1`. */
  packageManager: string | undefined;
  devEnginesPackageManager: DevEnginesPackageManager;
}

// Whether the package manager can resolve the version, and what it does when
// another one runs (`onFail`), is left to it and to Corepack.
const devEngine = z.object({
  name: z.string().regex(/^[^\s@]+$/u),
  version: z.string().optional(),
});

// Corepack reads `null` as no declaration too.
const devEngines = z
  .object({
    packageManager: z
      .union([devEngine, z.array(devEngine).nonempty()])
      .nullish(),
  })
  .nullish()
  .transform((engines): DevEnginesPackageManager => {
    const packageManager = engines?.packageManager ?? undefined;

    if (packageManager === undefined) {
      return { kind: "absent" };
    }

    return Array.isArray(packageManager)
      ? { kind: "list", names: packageManager.map(({ name }) => name) }
      : { kind: "single", name: packageManager.name };
  });

const manifest = z.object({
  dependencies: z.record(z.string(), z.unknown()).default({}),
  devDependencies: z.record(z.string(), z.unknown()).default({}),
  // A malformed declaration must not keep a policy that needs only the
  // dependencies from reading them.
  devEngines: devEngines.catch({ kind: "malformed" }),
  packageManager: z.string().optional(),
});

/** Reads a repository's root `package.json`, or why it cannot be read. */
export const parseRootPackageJson = (
  source: string
): { packageJson: RootPackageJson } | { reason: string } => {
  let value: unknown;

  try {
    value = JSON.parse(source);
  } catch {
    return { reason: "the root package.json is not JSON" };
  }

  const { data } = manifest.safeParse(value);

  return data === undefined
    ? { reason: "the root package.json is not a package manifest" }
    : {
        packageJson: {
          dependencies: new Set([
            ...Object.keys(data.dependencies),
            ...Object.keys(data.devDependencies),
          ]),
          devEnginesPackageManager: data.devEngines,
          packageManager: data.packageManager,
        },
      };
};
