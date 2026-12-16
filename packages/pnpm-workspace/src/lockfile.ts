import { parseAllDocuments } from "yaml";
import { z } from "zod";

const lockfileSchema = z.object({
  packages: z.record(z.string(), z.unknown()).nullish(),
});

/**
 * Reads the packages `pnpm-lock.yaml` resolves, as the versions of each
 * name. Every platform's build of a package with optional platform
 * dependencies is listed, not only the one this machine installs.
 *
 * pnpm 11 and later begin the file with a document of its own for the
 * packages that install pnpm and its configuration dependencies, so every
 * document is read.
 */
export const listLockedPackageVersions = (
  source: string
): Map<string, Set<string>> => {
  const versions = new Map<string, Set<string>>();

  for (const document of parseAllDocuments(source)) {
    if (document.errors.length > 0) {
      throw document.errors[0];
    }

    const lockfile = lockfileSchema.parse(document.toJS() ?? {});

    for (const key of Object.keys(lockfile.packages ?? {})) {
      // Lock files before version 9 begin the key with `/` and append the
      // peer dependencies a variant was resolved with in parentheses.
      const unprefixed = key.startsWith("/") ? key.slice(1) : key;
      const peers = unprefixed.indexOf("(");
      const id = peers === -1 ? unprefixed : unprefixed.slice(0, peers);
      // A scope's leading `@` is part of the name.
      const separator = id.indexOf("@", 1);

      if (separator > 0) {
        const name = id.slice(0, separator);
        const known = versions.get(name) ?? new Set<string>();

        known.add(id.slice(separator + 1));
        versions.set(name, known);
      }
    }
  }

  return versions;
};
