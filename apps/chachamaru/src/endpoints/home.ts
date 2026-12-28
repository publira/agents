import {
  BRANCH_CLEANUP_CONFIG_PATH,
  BRANCH_CLEANUP_CONFIG_SCHEMA_URL,
  REGENERATION_CONFIG_PATH,
  REGENERATION_CONFIG_SCHEMA_URL,
  REVIEW_SIZE_CONFIG_PATH,
  REVIEW_SIZE_CONFIG_SCHEMA_URL,
} from "@publira/maintenance-policies";

const ORGANIZATION_URL = "https://github.com/publira";
const REPOSITORY_URL = `${ORGANIZATION_URL}/agents`;
const README_URL = `${REPOSITORY_URL}/blob/main/apps/chachamaru/README.md`;

// The schemas are served from the bot's production domain, as the page is.
const { origin: ORIGIN } = new URL(REVIEW_SIZE_CONFIG_SCHEMA_URL);

const link = (url: string, text: string): string =>
  `<a href="${url}">${text}</a>`;

/** Links a section of the README by the anchor GitHub gives its heading. */
const section = (anchor: string, text: string): string =>
  link(`${README_URL}#${anchor}`, text);

// The `teahouse` icon of Maki 8.2.0 (https://github.com/mapbox/maki), which is
// in the public domain under CC0 1.0, on a tile in the colors of Publira's mark.
const MARK = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#1f1d1a"/><path transform="translate(4 4.8) scale(1.6)" fill="#f5f5f2" d="M8.00002 5C8.00002 5 10 4.9 10 3.4 10 2.46598 9.17751 2.20864 8.47606 1.98917 7.95458 1.82601 7.5 1.68378 7.5 1.3 7.5.386843 8 0 8 0 8 0 7 .531581 7 1.5 7 2.21063 7.54045 2.46176 8.05947 2.70292 8.53888 2.92568 9 3.13994 9 3.7 9 4.7 8.00002 5 8.00002 5ZM11.8372 6.67447C11.3755 8.62063 10.7854 11.1073 9 12V14H6V12C4.21455 11.1073 3.62454 8.62063 3.16276 6.67447 3.10728 6.44061 3.05364 6.21455 3 6H12C11.9464 6.21453 11.8927 6.44063 11.8372 6.67447ZM6.99998 4C6.99998 5 5.49998 5 5.49998 5 5.49998 5 6.29295 4.9 6.29295 4.3 6.29295 4.02526 6.01604 3.85489 5.71852 3.67184 5.37315 3.45935 5 3.22977 5 2.8 5 1.9661 5.99998 1.5 5.99998 1.5 5.99998 1.5 5.49998 1.77344 5.49998 2.5 5.49998 2.88823 5.85322 3.04095 6.21687 3.19818 6.60257 3.36494 6.99998 3.53675 6.99998 4Z"/></svg>`;

// The light colors are the roles of the same names in Publira's design tokens
// (https://github.com/publira/design-tokens), which define no dark ones yet.
const STYLE = `
:root {
  color-scheme: light dark;
  --background: #f5f5f2;
  --foreground: #1f1d1a;
  --surface: #fafaf8;
  --muted-foreground: #5f5e59;
  --border: #d6d6d0;
  --primary: #2b4c8c;
}
@media (prefers-color-scheme: dark) {
  :root {
    --background: #1a1916;
    --foreground: #ecece7;
    --surface: #23211e;
    --muted-foreground: #aeaca4;
    --border: #45423c;
    --primary: #a9c0f0;
  }
}
* { box-sizing: border-box; }
body {
  margin: 0;
  background: var(--background);
  color: var(--foreground);
  font-family: system-ui, sans-serif;
  line-height: 1.6;
  overflow-wrap: break-word;
}
header, main, footer {
  max-width: 44rem;
  margin: 0 auto;
  padding: 0 1.25rem;
}
header { padding-top: clamp(2rem, 8vw, 4.5rem); }
footer { padding-bottom: 3rem; }
header svg {
  display: block;
  width: 3.5rem;
  height: 3.5rem;
  border: 1px solid var(--border);
  border-radius: 0.8rem;
}
h1, h2, h3 { line-height: 1.25; text-wrap: balance; }
h1 { margin: 1.25rem 0 0; font-size: clamp(2rem, 8vw, 2.75rem); letter-spacing: -0.02em; }
h2 { margin: 3rem 0 0; padding-top: 1.5rem; border-top: 1px solid var(--border); font-size: 1.5rem; }
h3 { margin: 1.75rem 0 0; font-size: 1.0625rem; }
p { margin: 0.5rem 0 0; }
.lede { margin-top: 0.75rem; font-size: 1.1875rem; }
.note, footer { color: var(--muted-foreground); }
a { color: var(--primary); text-underline-offset: 0.2em; }
a:hover { text-decoration-thickness: 2px; }
a:focus-visible { outline: 2px solid var(--primary); outline-offset: 3px; border-radius: 2px; }
nav ul { display: flex; flex-wrap: wrap; gap: 0.5rem 1.5rem; margin: 1.5rem 0 0; padding: 0; list-style: none; }
code { font-family: ui-monospace, Menlo, Consolas, monospace; font-size: 0.875em; overflow-wrap: anywhere; }
pre {
  margin: 1rem 0 0;
  padding: 0.875rem 1rem;
  border: 1px solid var(--border);
  border-radius: 0.5rem;
  background: var(--surface);
  white-space: pre-wrap;
}
footer p { margin-top: 3rem; padding-top: 1.5rem; border-top: 1px solid var(--border); }
`;

const DESCRIPTION =
  "Chachamaru is the bot that maintains the repositories of the Publira organization on GitHub.";

const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Chachamaru, Publira's maintenance bot</title>
<meta name="description" content="${DESCRIPTION}">
<link rel="canonical" href="${ORIGIN}/">
<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,${encodeURIComponent(MARK)}">
<style>${STYLE}</style>
</head>
<body>
<header>
${MARK.replace("<svg ", '<svg aria-hidden="true" ')}
<h1>Chachamaru</h1>
<p class="lede">The bot that maintains the repositories of the Publira organization on GitHub.</p>
<p>It keeps dependencies current, reviews and labels pull requests, and keeps issues in order. Jobs that follow fixed rules run as plain code, and a model takes only the work that needs judgment. On GitHub you meet it as <code>chachamaru-bot</code>.</p>
<nav aria-label="Project">
<ul>
<li>${link(README_URL, "README")}</li>
<li>${link(REPOSITORY_URL, "Source code")}</li>
<li>${link(ORGANIZATION_URL, "Publira on GitHub")}</li>
</ul>
</nav>
</header>
<main>
<section aria-labelledby="jobs">
<h2 id="jobs">What it does</h2>
<h3>Renovate pull requests</h3>
<p>Approves an update once a maintainer has ${section("renovate-approval", "approved and merged the same one")} in another repository, and can have GitHub ${section("renovate-auto-merge", "merge it")}. Commits what Renovate leaves behind: ${section("dev-container-lock-files", "Dev Container lock files")}, ${section("generated-output", "generated output")}, and ${section("lint-fixes", "lint fixes")}. Asks a maintainer whether to ${section("release-age-exemptions", "exempt a version")} that is too new for pnpm's <code>minimumReleaseAge</code>.</p>
<h3>Reviews and approvals</h3>
<p>Approves a pull request ${section("approving-on-a-maintainers-command", "on a maintainer's command")}, or ${section("approving-on-codexs-code-review", "when Codex's code review has no findings")}. Requests changes while a description does not ${section("reviewing-agent-disclosures", "disclose the coding agents")} that its commits do, while its title and description ${section("checking-the-squash-commits-message", "would not pass commitlint")} as the squash commit, or while a pull request leaves one of ${section("reviewing-the-bots-configuration-files", "the bot's configuration files")} invalid. Labels the pull requests that ${section("labelling-agent-assisted-pull-requests", "an agent assisted")}, and each one's expected ${section("labelling-the-review-size", "review size")}. Tells a maintainer who asks ${section("asking-for-the-status", "what it makes of a pull request")}, such as why it did not approve one.</p>
<h3>Issues</h3>
<p>Fills in the ${section("issue-metadata", "type, fields, labels, and milestone")} that an issue lacks. Moves a parent issue to In progress ${section("starting-parent-issues", "once a sub-issue is started")}, and closes it ${section("closing-completed-issues", "once all of them are closed")}. Takes the ${section("clearing-waiting-for-release", "<code>waiting-for-release</code> label")} off an issue once a release carries what it waited for. Asks the assignees of an issue that is In progress without any activity whether they still work on it, and ${section("releasing-stale-claims", "releases it")} when nobody answers.</p>
<h3>Scheduled upkeep</h3>
<p>Every week, updates the ${section("agent-skills-updates", "agent skills")} that the repositories vendor. Every day, removes the expired exemptions from <code>minimumReleaseAge</code> and ${section("inactive-branch-cleanup", "cleans up inactive branches")} in repositories that opt in. Every six hours, looks for open issues that ${section("reconciliation", "still lack metadata")}.</p>
</section>
<section aria-labelledby="use">
<h2 id="use">What you can use</h2>
<p>A repository that the bot maintains can configure jobs with files of its own. Each file has a JSON Schema, with which an editor completes and checks it, and the bot reviews a pull request that changes one.</p>
<h3><code>${REGENERATION_CONFIG_PATH}</code></h3>
<p>How to regenerate the generated output when Renovate updates a generator. See ${section("generated-output", "how to write the regeneration file")} and ${link(REGENERATION_CONFIG_SCHEMA_URL, "the regeneration schema")}.</p>
<h3><code>${REVIEW_SIZE_CONFIG_PATH}</code></h3>
<p>What the repository's files weigh in the review size of a pull request. See ${section("labelling-the-review-size", "how to write the review size file")} and ${link(REVIEW_SIZE_CONFIG_SCHEMA_URL, "the review size schema")}.</p>
<h3><code>${BRANCH_CLEANUP_CONFIG_PATH}</code></h3>
<p>Which inactive branches the bot can clean up. See ${section("inactive-branch-cleanup", "how to opt in")} and ${link(BRANCH_CLEANUP_CONFIG_SCHEMA_URL, "the branch cleanup schema")}.</p>
<h3>Score a diff before you open its pull request</h3>
<p>In a repository with a review size file, <code>POST /review-size</code> answers the score and the label that the bot would give your changes. Put the repository's name in place of <code>owner/name</code>:</p>
<pre><code>git diff origin/main...HEAD |
  curl -fsS --data-binary @- \\
  "${ORIGIN}/review-size?repository=owner/name"</code></pre>
<p class="note">It asks for no credentials and logs no part of the diff. See ${section("scoring-a-diff-before-opening-its-pull-request", "what the endpoint answers and refuses")}.</p>
</section>
</main>
<footer>
<p>Chachamaru is open source, under the ${link(`${REPOSITORY_URL}/blob/main/LICENSE`, "Apache License 2.0")}.</p>
</footer>
</body>
</html>
`;

const HEADERS = {
  "cache-control": "public, max-age=3600",
  // Has the browser hold the page to what it promises: no script, and nothing
  // loaded from anywhere.
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "content-type": "text/html; charset=utf-8",
};

/**
 * Answers a request for the bot's home page, the same for everyone: it holds
 * nothing about the deployment, its settings, or the repositories the App is
 * installed on.
 */
export const respondWithHomePage = (request: Request): Response =>
  new Response(request.method === "HEAD" ? null : PAGE, { headers: HEADERS });
