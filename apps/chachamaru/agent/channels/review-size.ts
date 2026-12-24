import { createGitHubClient } from "@publira/github";
import { defineChannel, POST } from "eve/channels";

import { createReviewSizeEndpoint } from "#endpoints/review-size.ts";
import { getGitHubApp } from "#runtime/github-app.ts";

const scoreReviewSize = createReviewSizeEndpoint({
  // Without the App, as in a local `eve dev`, only public repositories can
  // be read, anonymously.
  getOctokit: (repository) =>
    getGitHubApp()?.getRepositoryOctokit(repository) ?? createGitHubClient(),
});

// Scores a diff before its pull request is opened. It answers a score
// computed from public weights and changes nothing, so it takes no
// authenticator; a rate limit in the Vercel Firewall protects it instead.
export default defineChannel({
  routes: [POST("/review-size", (request) => scoreReviewSize(request))],
});
