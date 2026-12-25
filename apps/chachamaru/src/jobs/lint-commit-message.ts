// The preset resolves this module of its package when it is imported. Naming
// it here has the build keep it beside the preset; see `agent/agent.ts`.
import "@publira/commitlint-config/formatter";
import conventional from "@commitlint/config-conventional";
import lint from "@commitlint/lint";
import preset from "@publira/commitlint-config";
import createParserPreset from "conventional-changelog-conventionalcommits";
import { z } from "zod";

/** A rule of the preset that a commit message breaks. */
export interface BrokenRule {
  /** Such as `type-empty`. */
  name: string;
  /** What commitlint says about it, which can quote the message. */
  message: string;
}

type Rules = NonNullable<Parameters<typeof lint>[1]>;

type Options = NonNullable<Parameters<typeof lint>[2]>;

type Plugins = NonNullable<Options["plugins"]>;

// A configuration may name a function in place of a rule's settings, which
// the loader calls. The preset has none.
const settledRules = z.custom<Rules>(
  (rules) => z.record(z.string(), z.array(z.unknown())).safeParse(rules).success
);

// A configuration may also name the package of a plugin, which the loader
// imports. The preset has the plugins themselves.
const importedPlugin = z.custom<Plugins[string]>(
  (plugin) => z.object({ rules: z.looseObject({}) }).safeParse(plugin).success
);

// The preset's types do not tell what it returns.
const parserPreset = z.object({ parser: z.looseObject({}) });

// What `@commitlint/load` makes of the preset: the rules and the parser of
// the configuration it extends, below its own. The loader looks for packages
// and configuration files on the disk, which a bundled function lacks, so the
// parts are put together here, and a test compares them with the loader's.
export const COMMITLINT_RULES: Rules = settledRules.parse({
  ...conventional.rules,
  ...preset.rules,
});

export const COMMITLINT_PLUGINS: Plugins = Object.fromEntries(
  z
    .array(importedPlugin)
    .parse(preset.plugins)
    .map((plugin, index) => [`local:${index}`, plugin])
);

export const { parser: COMMITLINT_PARSER_OPTIONS } =
  parserPreset.parse(createParserPreset());

/**
 * Lists the rules of `@publira/commitlint-config` that a commit message
 * breaks, warnings aside, as commitlint decides in a repository that extends
 * the preset and overrides nothing. A repository's own configuration is code,
 * which the bot does not load.
 */
export const lintCommitMessage = async (
  message: string
): Promise<BrokenRule[]> => {
  const { errors } = await lint(message, COMMITLINT_RULES, {
    parserOpts: COMMITLINT_PARSER_OPTIONS,
    plugins: COMMITLINT_PLUGINS,
  });

  return errors.map(({ message: text, name }) => ({ message: text, name }));
};
