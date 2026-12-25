import { z } from "zod";

/** What the bot reads of a repository's root `package.json`. */
export interface RootPackageJson {
  /** The names of its dependencies and its development dependencies. */
  dependencies: ReadonlySet<string>;
  packageManager: string | undefined;
}

const manifest = z.object({
  dependencies: z.record(z.string(), z.unknown()).default({}),
  devDependencies: z.record(z.string(), z.unknown()).default({}),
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
          packageManager: data.packageManager,
        },
      };
};
