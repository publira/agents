import { defineDynamic, defineTool } from "eve/tools";
import eveBash from "eve/tools/bash";
import eveEditFile from "eve/tools/edit_file";
import eveReadFile from "eve/tools/read_file";
import eveWriteFile from "eve/tools/write_file";

import { lintFixTargetOf } from "#agent/lib/lint-fix-target.ts";

const COMMAND_TIMEOUT_SECONDS = 60;

// eve's `bash`, with every command killed at a time limit. Without one, eve
// lets a slow command go on in the background, where it could still change
// the checkout while the job checks it.
const boundedBash = defineTool({
  ...eveBash,
  execute: ({ timeout = COMMAND_TIMEOUT_SECONDS, ...input }, ctx) =>
    eveBash.execute(
      { ...input, timeout: Math.min(timeout, COMMAND_TIMEOUT_SECONDS) },
      ctx
    ),
});

// The model works on the repository's files in the sessions of the lint fix
// only: a maintainer's session has no sandbox.
export default defineDynamic((ctx) =>
  lintFixTargetOf(ctx) === undefined
    ? null
    : {
        bash: boundedBash,
        edit_file: eveEditFile,
        read_file: eveReadFile,
        write_file: eveWriteFile,
      }
);
