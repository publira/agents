import type { GitHubApp, Octokit } from "@publira/github";

import type { Log } from "#runtime/log.ts";
import type { SessionSandbox } from "#sandbox/session.ts";

/** What a job that runs in an eve session gets of it and the deployment. */
export interface SessionOptions {
  /** `undefined` when the GitHub App is not configured. */
  app: GitHubApp | undefined;
  /** Opens the session's sandbox. */
  openSandbox: () => Promise<SessionSandbox>;
  /** Writes nothing to GitHub. */
  dryRun: boolean;
  log: Log;
}

/** The App's clients for the installation a session works in. */
export const connect = async (
  app: GitHubApp | undefined,
  { installationId }: { installationId: number }
): Promise<{ app: GitHubApp; botLogin: string; octokit: Octokit }> => {
  if (app === undefined) {
    throw new Error("The GitHub App is not configured");
  }

  const [octokit, botLogin] = await Promise.all([
    app.getInstallationOctokit(installationId),
    app.getBotLogin(),
  ]);

  return { app, botLogin, octokit };
};
