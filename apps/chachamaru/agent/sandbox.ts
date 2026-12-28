import { defineSandbox } from "eve/sandbox";
import { VercelSandbox } from "eve/sandbox/vercel";

/**
 * The vCPUs of the sandbox, which bring 2 GB of memory each. oxlint, when
 * the configuration loads JS plugins, maps 6 GiB for each lint thread in one
 * request, and a machine with heuristic overcommit and no swap, as a Vercel
 * Sandbox is, refuses a request larger than its memory: with two vCPUs oxlint
 * aborts before it lints a file. Four is the fewest that leave it room.
 */
const VCPUS = 4;

// Without a `prepare` step, the build needs no Vercel credentials.
export const environment = VercelSandbox.environment();

// Only the sessions of the bot's jobs open a sandbox: eve opens one once a
// hook or a tool asks for it, and the other sessions have no tool that does.
export default defineSandbox(async () => {
  const sandbox = await environment.open({
    env: { CI: "true", COREPACK_ENABLE_DOWNLOAD_PROMPT: "0", NO_COLOR: "1" },
    resources: { vcpus: VCPUS },
  });

  // eve's image has npm but no pnpm; Corepack runs the version that the
  // repository's `packageManager` or `devEngines.packageManager` declares.
  // `npm` stays the image's, because Corepack's would refuse to run in a
  // repository that declares pnpm.
  const { exitCode, stderr } = await sandbox.run({
    command: "sudo corepack enable pnpm",
  });

  if (exitCode !== 0) {
    throw new Error(`Corepack could not enable pnpm: ${stderr}`);
  }

  return sandbox;
});
