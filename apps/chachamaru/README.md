# Chachamaru

An [eve](https://eve.dev/) app deployed to Vercel that hosts the jobs that keep Publira's repositories maintained. Jobs that follow fixed rules run as plain code without a model, and the eve agent takes the work that needs judgment.

The bot's home page, <https://chachamaru.publira.dev/>, introduces it to people who meet it on GitHub: what it does, in short, and what a repository can use directly. It links to the sections below for the details.

## Development

Build the packages as the [repository README](../../README.md#development) describes, then start the bot locally from the repository root with `pnpm --filter @publira/chachamaru dev`. eve asks for a model connection the first time.

[AGENTS.md](AGENTS.md) describes the bot's conventions.

## GitHub App

The bot acts on repositories as a GitHub App, installed on the repositories it maintains. Register the App with:

- **GitHub App name**: `Chachamaru Bot`. GitHub derives the slug, `chachamaru-bot`, and the bot's login, `chachamaru-bot[bot]`, from the name.
- **Webhook URL**: `https://chachamaru.publira.dev/github/webhooks`, the production domain, with a random **webhook secret**. Use the custom domain, not a `*.vercel.app` one, which someone else could claim once the project gives it up. Install the App only once the production deployment has the credentials below; until then the route answers `503`. GitHub does not retry a failed delivery; the bot [asks for it again](#redelivery) for a few hours, and after that it can be redelivered only by hand, within three days.
- **Repository permissions**:
  - Metadata: read. Required by every App. Reads how a repository squashes a pull request, for the [check of the squash commit's message](#checking-the-squash-commits-message). Also tells whether the reviewer of a precedent, the author of a reply that approves a [release age exemption](#release-age-exemptions), the author of a command to [approve](#approving-on-a-maintainers-command), to [trim a description](#trimming-a-description-after-its-trailers), or to [tell the status](#asking-for-the-status), or who replied in one of [Codex's review threads](#resolving-codexs-answered-threads), can write to the repository, which is what makes them a maintainer: an author association reads `CONTRIBUTOR` to the App for a member whose organization membership is private.
  - Contents: read and write. Reads files, such as the root `package.json` that tells whether a repository [adopted the commitlint preset](#checking-the-squash-commits-message), and compares the commit a release is tagged on with the default branch's history, reads when a pull request's branch was last pushed, reads the `.chachamaru/review-size.yml` and the `.gitattributes` that decide a [review size](#labelling-the-review-size), and the [files under `.chachamaru/`](#reviewing-the-bots-configuration-files) at a pull request's head, creates the branches and commits of maintenance pull requests, commits the synced Dev Container lock files, the regenerated output, the lint fixes, and the release age exemptions a maintainer approved to Renovate pull requests, and merges the Renovate pull requests the bot auto-merges. Resolving [Codex's review threads](#resolving-codexs-answered-threads) may need write access here besides Pull requests; GitHub does not document it.
  - Pull requests: read and write. Opens pull requests, submits reviews, resolves [Codex's answered review threads](#resolving-codexs-answered-threads), minimizes the bot's outdated or resolved ones, and updates or dismisses its change requests, enables auto-merge or queues a pull request, adds or removes the `ai-assisted` label, adds a [`size/*` label](#labelling-the-review-size), [trims a description](#trimming-a-description-after-its-trailers) on a maintainer's command, answers [another](#asking-for-the-status) in a comment, comments on a Renovate pull request whose lint findings a model could not fix, on one whose [generated output](#failed-regenerations) the bot could not regenerate, minimizing that comment as resolved or showing it again, and on one that changes a [file under `.chachamaru/`](#reviewing-the-bots-configuration-files) the bot does not know, and asks on one whether to exempt versions from `minimumReleaseAge`, recording a maintainer's approval in that comment.
  - Issues: read and write. Reads an issue's parent and sub-issues, closes an issue whose sub-issues are all closed, and comments on it, and moves an issue to In progress once one of its sub-issues is started. Reads the issues labelled `waiting-for-release` and when the label was applied, takes it off those whose prerequisite a release carries, and comments on them. [Reacts](#acknowledging-commands) to the comments that give the bot a command. Gives an issue the type, field values, labels, and milestone it [lacks](#issue-metadata), and reads the issues related to it. Reads the assignees, the status, and the timeline of the issues somebody claims, asks the assignees of a [stale claim](#releasing-stale-claims) in a comment, and removes them and sets the status back when nobody answers. With Pull requests: read, it tells whether an open pull request closes the issue.
  - Inactive branch cleanup uses the existing Contents, Pull requests, and Issues permissions to read activity and associations and update refs. The App must be able to read every declared issue repository. Do not grant the App a deletion bypass for this job.
  - Checks: read, and Commit statuses: read. Tell whether a pull request's CI passed.
- **Organization permissions**:
  - Issue Fields: read, and Issue Types: read. Read the definitions of the organization's issue fields, and which issue types each is pinned to, to fill in an issue's [metadata](#issue-metadata). The bot reads a repository's enabled issue types with the Metadata permission, and it never changes a definition. Without these permissions it fills in the rest and leaves the fields.
- **Account permissions**: none.
- **Events**: only those the bot handles; see `src/webhooks/handlers.ts`. GitHub sends installation events regardless. They are now:
  - Issues and Sub-issues: close an issue as completed when all of its sub-issues are closed, and move it to In progress when one of them is started. Issues also: complete the metadata of an issue when it is opened.
  - Pull request: label a pull request `ai-assisted` when its commits disclose a coding agent, request changes while its description does not end with their disclosures, while its title and description [would not pass commitlint](#checking-the-squash-commits-message), or while it leaves one of [the bot's configuration files](#reviewing-the-bots-configuration-files) invalid, and look again at [Codex's code review](#approving-on-codexs-code-review), whose clean result may have waited for any of them. Also label one with its expected [review size](#labelling-the-review-size) when it is opened or marked ready for review.
  - Release: take `waiting-for-release` off the issues whose prerequisite a published release carries, prereleases aside.
  - Issue comment: commit the `minimumReleaseAgeExclude` entries a maintainer approved in a reply on a Renovate pull request, approve a pull request when a maintainer comments the [command](#approving-on-a-maintainers-command), trim its description on [another](#trimming-a-description-after-its-trailers), tell what the bot makes of it on [a third](#asking-for-the-status), and approve one when [Codex's code review](#approving-on-codexs-code-review) of its head is clean.
  - Check suite, Pull request, and Status: commit the regenerated Dev Container lock file to a Renovate pull request that bumps a Feature, commit the regenerated output to one that updates a code generator, commit the automatic lint fixes, or a model's fixes of the findings they leave, to one whose checks failed, or ask whether to exempt the versions pnpm refused to install for `minimumReleaseAge`, approve a Renovate pull request when a maintainer approved and merged the same update in another Publira repository, and auto-merge it when that is on.
- **Where can this App be installed**: only on this account. Install it on selected repositories, not all of them.

The bot reads the App's credentials from three environment variables:

| Variable | Value |
| --- | --- |
| `GITHUB_APP_ID` | The App ID |
| `GITHUB_APP_PRIVATE_KEY` | A private key of the App, in PEM; line breaks may be written as `\n` |
| `GITHUB_WEBHOOK_SECRET` | The webhook secret |

Set the production App's values in the Vercel project's Production environment only, as sensitive variables. For local development, register a separate development App on a test repository, put its values in `.env.local` in this directory, which Git ignores and `eve dev` loads, and forward its webhooks to the local server through a tunnel. The tests use generated keys and never reach GitHub.

## Operation

### Settings

Environment variables of the Vercel project turn the bot's writes on and off. Each is `true` or `false`; without it, or with it empty, the default applies. Any other value is logged as an error and read as the safe side: a dry run, or auto-merge off. Vercel applies a changed value to the next deployment, so redeploy after changing one.

| Variable | Default | Effect |
| --- | --- | --- |
| `DRY_RUN` | `false` | Every job still evaluates and logs what it would do, but writes nothing to GitHub: no review, updated, dismissed, or minimized review, auto-merge, commit, branch, pull request, label, trimmed description, comment, reaction, issue metadata, or [release of an issue](#releasing-stale-claims), and no request to deliver a webhook again. The [reconciliation of issue metadata](#reconciliation) asks no model then. |
| `RENOVATE_AUTO_MERGE` | `false` | Has GitHub merge the Renovate pull requests the bot approved; see below. |

The bot acts only on the repositories the App is installed on. To start on a new feature or more repositories, install the App on a few of them, run with `DRY_RUN=true`, read the logs, and then turn `DRY_RUN` off and widen the installation.

Every write is idempotent. A job checks what is already in place before it writes, so a webhook delivered twice, a redelivery, or the next scheduled run changes nothing that is already done. The requests to GitHub and the npm registry time out, and the reads among them are tried again after a server error, a rate limit, or a failed connection; writes are not, since a failed write may still have been applied. A job that still cannot tell the state of a repository, its CI, or a pull request does nothing, and its next run tries again.

A model takes part in three jobs only. It removes expired `minimumReleaseAgeExclude` entries whose comments the fixed rules cannot sort out; it sees only that block of `pnpm-workspace.yaml`, and it is not asked when no entry has expired. And it fixes the [lint findings](#findings-the-automatic-fix-leaves) that the automatic lint fixes leave on a Renovate pull request, in that fix's sandbox, cut off from the network; it sees only the check's output and the automatic fix's diff, and the bot checks its changes itself before it commits them. It also proposes an issue's missing [metadata](#issue-metadata), in one call without tools; the bot checks the answers and writes them. No model of the bot takes part in approving, on a command, on Codex's code review, or otherwise, merging, telling the status of a pull request, syncing lock files, regenerating output, the automatic lint fixes, release age exemptions, updating agent skills, closing, starting, or releasing issues, labelling pull requests, reviewing their agent disclosures, checking the messages of their squash commits, trimming their descriptions, clearing `waiting-for-release`, or redelivering webhooks. The agent has a shell, file tools, and a sandbox only in the sessions of the lint fixes; in any other, it has none of them. The regeneration of generated output and the agent skills update run in sessions with a sandbox too, but their sessions end before a model is called; see [Sandbox sessions](#sandbox-sessions).

The models are Anthropic's, through AI Gateway, which calls them with the Anthropic API key registered in the team's AI Gateway settings (Bring Your Own Key), so that the API credits of that key's Console organization pay for them. Every call allows only Anthropic itself to serve it (`only: ["anthropic"]`): AI Gateway serves the same models through Amazon Bedrock and Google Vertex AI as well, on Vercel's credentials, which the key's credits do not pay for. When a call on the key fails, AI Gateway still tries it again on Vercel's credentials and charges the team's AI Gateway Credits, unless Fallback to Vercel Keys is off in the team's AI Gateway settings.

### Inactive branch cleanup

At 02:30 UTC daily, Chachamaru checks repositories with `.chachamaru/branch-cleanup.yml` on the default branch. This file opts the repository into cleanup. Set the deployment's `DRY_RUN=true` to stop all GitHub writes, including branch deletions and backup creation, while still logging proposed cleanup.

```yaml
# yaml-language-server: $schema=https://chachamaru.publira.dev/schemas/branch-cleanup/v1.json
inactiveDays: 7
exclude:
  - release/**
  - ongoing-migration
issueRepositories: []
```

`inactiveDays` defaults to seven and accepts 1–365 days of 24 hours each. Exclusions are exact, case-sensitive branch names or prefixes ending in `/**`. The default branch is always excluded. `issueRepositories` is required. List every other `owner/repo` whose issues may link to branches in this repository, or use `[]` if all issue links are local. GitHub exposes development links only on the issues, and links can cross repositories. Enable cleanup only where maintainers can account for all such repositories and the App is installed with issue access on each of them. Each issue source is read through its own installation. Remove the file to opt out.

The bot reads paginated repository activity, including branch creations and pushes, and requires a dated entry matching the tip. A new branch at an old commit is still new. An unlisted branch or an incomplete or inaccessible response leaves the branch in place. The bot checks both sides of open pull requests, including drafts, development branches linked to open or closed issues, classic branch protection, and active deletion rulesets. Rules unrelated to deletion, such as required signatures, do not exclude a branch. The latest branch activity and current default tip are checked again before GitHub receives a guarded update. The job runs entirely in the app runtime, with no model or repository code execution.

If the tip is reachable from the checked default branch tip, GitHub deletes the ref only if it still has the evaluated SHA. Otherwise, the same atomic GitHub transaction creates a backup under `refs/chachamaru/branch-backups/` and deletes the branch. The backup must be created for the transaction to succeed. These refs are outside the branch and tag namespaces, so the cleanup job leaves them alone and they cannot match branch or release-tag workflows. Chachamaru retains the backup refs indefinitely. Retention depends on keeping the repository and its backup refs.

To restore a branch with unique commits, take `backupRef`, `branch`, and `sha` from the structured log, and run in a clone with write access:

```sh
git fetch origin "$backupRef"
git push --force-with-lease="refs/heads/$branch:" origin "FETCH_HEAD:refs/heads/$branch"
```

The empty lease requires the branch to be absent. For a deleted branch that was reachable from the default branch, use the logged SHA in place of `FETCH_HEAD` after fetching the default branch. Restore operations are subject to GitHub's branch rules.

GitHub guards the old SHA and the backup transaction. It cannot atomically verify activity, issue links, pull request use, or default branch ancestry with that write. A new association, a recreation at the same SHA, or a rewrite of the default branch after its final read can still race with deletion. Activity may also be delayed by GitHub. Leave branches with that risk outside cleanup through exclusions. The log records `owner`, `repo`, `branch`, `sha`, `lastActivity`, `status`, `reason`, and `backupRef` when applicable. A write failure or ambiguous response is logged and never retried within the run.

### Webhook deliveries

The route that takes GitHub's deliveries checks the signature and, before it answers `202`, starts an [eve](https://eve.dev/) workflow for the delivery, which runs each of the event's handlers as a step of its own. A step that fails, such as on a server error of GitHub's, or whose function is stopped, is tried again by itself, without the other handlers of the event and without a redelivery. A step gets four attempts: the second a minute after the first failed, the third two minutes after that, and the fourth four minutes later. When GitHub names a longer wait with a rate limit, the next attempt waits that long, up to an hour. A payload that lacks what a handler reads is not tried again. A delivery whose workflow cannot be started is answered with `500` and none of its handlers run, so GitHub records it as failed and it can be [redelivered](#redelivery).

The workflow is started with what each handler reads of the payload and nothing else: the numbers and names that identify the repository and the issue or pull request, and, for a comment, its text, by which a command is recognized. eve keeps that with the run, as the Vercel project's workflow data, for a private repository too. No title, description, or body of an issue or a pull request is among it.

The handlers of the Renovate updates are the exception. They start the [sandbox sessions](#sandbox-sessions), which only the route can, so they run once, in the function of the request after its answer, and the hourly sweep takes up what they miss. Locally, under `eve dev`, which cannot start a workflow, every handler runs that way.

#### Redelivery

GitHub does not retry a delivery that failed: one that the route answered with an error, or did not answer within 10 seconds, or that did not reach it. Every hour, at minute 45, the bot reads the App's deliveries of the last three hours from GitHub and asks GitHub to make those again of which every attempt failed. A delivery gets three attempts in all, GitHub's first and any made by hand included; after that the bot gives up on it. One with a successful attempt is never requested. GitHub's list is the only record the bot keeps of this, so it decides only on a delivery whose first attempt is within the three hours, since it could not count the attempts of an older one.

This needs no permission: GitHub lets an App read and redeliver its own deliveries. It does not cover:

- a delivery whose first attempt is more than three hours old when the bot runs, such as from a longer outage of the bot, or one that the bot gave up on. Redeliver it by hand in the App's settings, under Advanced, within three days;
- a handler that failed after the route answered, which GitHub recorded as a success. The workflow tries it again, up to four attempts, and after the last one only the `Webhook handler failed` line tells. The hourly sweep takes up what the handlers of the Renovate updates miss.

### Logs

The bot writes one JSON object per line to the Vercel project's runtime logs, without tokens, keys, the webhook secret, or file contents. Each line names the `job` (or the `schedule`), the `installation`, the `owner` and `repo`, the `pullRequest`, `dryRun`, and the webhook `delivery` it comes from, where they apply.

A [delivery](#webhook-deliveries) has lines of its own, which name the `delivery`, the `event`, and, when the route writes them, the `action`, the `installation`, and the `repository`: `Webhook accepted`; `Webhook workflow started`, with the `handlers` it runs and the ID of the run (`workflowRun`); or, as an error, `Webhook workflow failed to start`, with the `error`. Each attempt at a handler then ends with one line that names the `handler` and the `attempt`, from 1: `Webhook handled`; `Webhook handler failed; it is tried again`, a warning with the `error`, its `status`, the number of attempts the handler gets (`maxAttempts`), and the wait until the next (`retryInSeconds`); or `Webhook handler failed`, an error, after the last attempt or a failure that no attempt can get past. Every line a job writes in a step names the `handler` and the `attempt` too, so a job's own error line appears once for each attempt that failed, and the delivery's line tells whether another follows.

Beyond those, by job:

- `acknowledge-command`: whether the bot [reacted](#acknowledging-commands) to a comment that gives a command: the `status` (`acknowledged`, `would-acknowledge` in a dry run, or `failed`, logged as a warning, with the `error` and its `errorStatus`), the `reaction` with `reactionCreated`, and the comment (`requestComment`) and its author (`requestAuthor`). The command itself has a line of its own job. `modelInvoked` is always `false`.
- `answer-status-command`: the `status` (`answered`, `would-answer` in a dry run, or `skipped`), the `headSha` it evaluated, the `reason` it skipped the command, the `comment` with `commentCreated`, which is `false` when it updated its earlier answer, the comment that gave the command (`requestComment`) and its author (`requestAuthor`), and, in a dry run, the `answer` it would post. The jobs it [evaluates](#asking-for-the-status) log no lines of their own then, and a comment that is not the command gets no line. `modelInvoked` is always `false`.
- `apply-lint-fixes`: the `status`, the `headSha` it read, the `paths` it committed or would, the `reason` it left the pull request alone or why the automatic fix was not enough, whether `ultracite check` passed after the fix (`checkPassed`) and the end of its `output` when it did not, the `refusedPaths` that kept it from committing, and the `commit`. The evaluation that starts the fix logs the `headSha` and the eve `session` it started (`Lint fix started`), and the session's own lines name the `session` too. When the sandbox could not fetch the head or install, or a tool was killed during the check or the fix, the `step`, the `exitCode`, the start and the end of the command's `output`, and, for a killed tool, which one and by which signal (`reason`); when the model ran before a tool was killed in the check after its changes, the `model`, `modelStopped`, and `modelPaths` fields below as well. Whether a model was asked to fix the findings the automatic fix left (`modelInvoked`); when it was asked, the `model`, whether it was stopped before it finished (`modelStopped`) and by what (`modelStopReason`: its number of `steps`, or the `time` it may keep starting them), how many steps it finished (`modelSteps`), the start of its last reply when it finished on its own (`modelReply`), the tools it called, in order, with each command's exit code but not their input or output (`modelToolCalls`), and the model calls that failed, with their error's code, whether or not they were made again (`modelFailedCalls`), the last three also when its run failed, whether `ultracite check` passed after its changes (`modelCheckPassed`), the paths its changes and the automatic fix's change against the head (`modelPaths`), why the bot did not commit them (`modelReason`), with the `modelRefusedPaths` and the `suppressions`, as `path:line`, that refused them, or the error its run failed with (`modelError`), and the `comment` with `commentCreated`. When it posted a comment for the head or committed a fix that passes the check, how many of its comments on earlier heads it minimized as outdated (`minimizedComments`), why it left them (`minimizeSkipped`), or why it could not (`minimizeError`, with `minimizeErrorStatus`).
- `approve-equivalent-renovate-update`: the `status`; for a skipped pull request, the failed `condition` and its `detail`; for an approval, the `precedent` pull request, the maintainer whose approval of it counts (`precedentApprovedBy`), the `review` with `reviewCreated`, and, once the bot submitted it, how many of its earlier reviews it minimized (`minimizedReviews`) or why it could not (`minimizeError`, `minimizeErrorStatus`, logged as a warning). `modelInvoked` is always `false`.
- `approve-on-codex-review`: the `status` (`approved`, `would-approve` in a dry run, `withdrawn` when the bot took back the approval it had just submitted, `already-approved`, or `skipped`), the `headSha` it read, the `reason` it did not approve or took the approval back, the `review` with `reviewCreated`, Codex's comment it relied on (`codexSummary`), and the earlier approvals of this kind it dismissed, or would in a dry run (`withdrawnReviews`), with the reason (`withdrawReason`). Once the bot submitted an approval that stands, or in a dry run would submit one, the URLs of [Codex's answered threads](#resolving-codexs-answered-threads) (`answeredThreads`), how many of them it resolved (`resolvedThreads`, unset in a dry run), and why it could not read them or resolve all (`resolveError`, `resolveErrorStatus`, logged as a warning). Once the bot submitted an approval that stands, how many of its dismissed approvals it minimized as outdated (`minimizedReviews`) or why it could not (`minimizeError`, `minimizeErrorStatus`, logged as a warning). It logs a line for each event below, so most say `skipped` because Codex posted no review summary or is not done. `modelInvoked` is always `false`.
- `approve-on-command`: the `status` (`approved`, `would-approve` in a dry run, `withdrawn` when the bot took its approval back, `already-handled`, `already-approved`, or `skipped`), the `headSha` it read, the `reason` it skipped the command or took the approval back, the `review` with `reviewCreated`, the comment (`requestComment`) and its author (`requestAuthor`), and, once the bot submitted an approval that stands, how many of its dismissed approvals it minimized as outdated (`minimizedReviews`) or why it could not (`minimizeError`, `minimizeErrorStatus`, logged as a warning). A comment that is not the command gets no line. `modelInvoked` is always `false`.
- `auto-merge-renovate-update`: the decision (`autoMerge`), its reason (`autoMergeReason`), the `mergeMethod`, and what it took back (`autoMergeWithdrew`).
- `clear-waiting-for-release-labels`: the `release` tag and the commit it is on (`taggedSha`), one line for each open issue labelled `waiting-for-release`, with the `issue`, when the label was last applied (`labeledAt`) and the default branch's newest commit made by then (`labeledBranchSha`), the `status`, the `reason` the label was left, and the `comment` with `commentCreated`, or, logged as an error, the `error` and its `errorStatus`, and a last line with the number of `issues`; for a prerelease, a single line with the `status` and the `reason` it was skipped. `modelInvoked` is always `false`.
- `close-completed-parent-issue`: the parent `issue` and the closed or removed `subIssue` that led to it, the `status`, the `reason` an issue was left open, the number of `subIssues`, and the `comment` with `commentCreated`. `modelInvoked` is always `false`.
- `start-parent-issue`: the parent `issue` and the `subIssue` whose status changed or that was added, the `status`, the `reason` an issue was left as it is, the number of `subIssues`, and the `status` of the close evaluated again after it (`closeStatus`). `modelInvoked` is always `false`.
- `complete-issue-metadata`: the `issue`, the `status` (`completed`, `incomplete` when metadata it has to have is still missing, `planned` in a dry run, or `left`, with the `reason`), what it wrote or would (`type`, `milestone` by number, `labels`, and `fields` with their values, a text field by its name alone), what is still `missing`, the model's answers it refused (`rejected`), the definitions the App cannot read (`unavailable`), the writes that failed (`failures`, logged as an error), whether a model was asked (`modelInvoked`, with the `model`), and why it was not asked or gave no answer (`modelReason`). The reconciliation adds a last line with the number of issues it found (`candidates`) and `evaluated`. No line holds an issue's title or body.
- `release-stale-claims`: one line for each [claimed issue](#releasing-stale-claims) it evaluated, with the `issue`, the `status` (`asked`, `released`, `would-ask` or `would-release` in a dry run, or `left`, with the `reason`), the whole days since the last activity (`idleDays`), the day the issue is released on (`releaseOn`), and the `comment` with `commentCreated`; one that failed is logged as an error, with the `error` and its `status`. An issue that nobody claims, such as one without an assignee, gets no line. A last line has the number of claimed issues (`candidates`) and how many of them the run `evaluated`. `modelInvoked` is always `false`.
- `exempt-release-age-violations`: the `status`, the `headSha` it read, the `entries` it asks for or adds, the `reason` it left the pull request alone, such as a reply that does not count, the `comment` it asked in with `commentCreated`, the reply that approved the entries (`approvedIn`), the `subject` of the commit it would write in a dry run, the `commit`, how many of its questions it minimized as outdated (`minimizedComments`), why it left them (`minimizeSkipped`), or why it could not (`minimizeError`, with `minimizeErrorStatus`). For a reply, the `requestComment` and its `requestAuthor`. `modelInvoked` is always `false`.
- `comment-on-unknown-config-files`: the `status` (`commented`, `updated`, `would-comment` or `would-update` in a dry run, or `left`, with the `reason`), the `headSha` it read, the `files` under `.chachamaru/` that the bot [does not know](#reviewing-the-bots-configuration-files), and the `comment` with `commentCreated`. `modelInvoked` is always `false`.
- `label-agent-assisted-pull-request`: the `status`, the number of `commits` it read, and the `reason` it left the label as it is. `modelInvoked` is always `false`.
- `label-review-size`: the `status` (`added`, `would-add` in a dry run, or `left`), the `score` and its `label`, and the `reason` it added none. `modelInvoked` is always `false`.
- `request-changes`: whether the bot [requests changes](#requests-for-changes): the `status` (`requested`, `updated`, or `dismissed`, each with `would-` in a dry run, or `left`), the `headSha` and the number of `commits` it read, the `files` under `.chachamaru/` it read there, the names of commitlint's `rules` that the squash commit's message breaks, the `reason`, such as how many disclosures are missing, why each invalid file is, or why it left the reviews as they are, but never a title or a description, the `reviews` it submitted, updated, or dismissed, and, once every check passes, how many of its dismissed reviews it minimized as resolved (`minimizedReviews`) or why it could not (`minimizeError`, `minimizeErrorStatus`, logged as a warning). `modelInvoked` is always `false`.
- `sync-devcontainer-lock-file`: the `status`, the `headSha` it read, the `lockFiles` it compared or committed, the `reason` it left the pull request alone, the `commit`, and whether approval and auto-merge wait for the commit's push (`evaluationDeferred`). `modelInvoked` is always `false`.
- `regenerate-generated-output`: one line for each [target](#several-targets) the pull request triggers, naming the `target`, or one line without it for a pull request the job left alone. The `status`, the `headSha` it read, the target's generated `paths` it committed or would, the `ignoredPaths` its command changed outside them, the `reason` it left the pull request or the target alone, the `commit`, and whether approval and auto-merge wait for the commit's push (`evaluationDeferred`). When the sandbox could not fetch the head, install the generators, or run the command, the `step`, the `exitCode`, and the end of the command's `output`; when the target's regeneration threw, such as when the sandbox stopped, the `error`, logged as an error. The evaluation that starts the regeneration logs the `headSha`, the names of the `targets`, and the eve `session` it started (`Generated output regeneration started`), one that found it running logs that instead (`Generated output regeneration still running`), and the session's own lines name the `session` too. One more line tells what became of the [comment on a failure](#failed-regenerations) (`Regeneration failure comment evaluated`): the `status` (`commented`, `updated`, or `resolved`, each as `would-comment`, `would-update`, or `would-resolve` in a dry run, or `left`), the `comment` with `commentCreated`, the `reason` it was left, and, in a dry run, the `body` it would have. An evaluation that starts no regeneration logs it only when it minimizes the comment. When the comment could not be written, the `error` and its HTTP `status` (`Regeneration failure comment not kept`), logged as a warning. `modelInvoked` is always `false`.
- `remove-expired-release-age-exclusions`: the `status`, the `reason` a repository was skipped, such as a default branch that does not exist yet or has no `pnpm-workspace.yaml`, the `expired` entries, whether the rules or a model chose the lines (`editedBy`), whether a model was asked in this run (`modelInvoked`, with the `model`), and the `pullRequest` with `pullRequestCreated`.
- `redeliver-failed-webhooks`: one line for each delivery of which every attempt [failed](#redelivery), with its `guid`, which the lines of a delivery call `delivery`, its `event` and `action`, the `statusCode` of the last attempt, the number of `attempts` made before this run, and the `status`: `redelivered`, `would-redeliver` in a dry run, `gave-up`, or `failed`, logged as an error, with the `error` and its `errorStatus`. `redelivered` means that GitHub accepted the request; the next run sees how the attempt ended. A last line has the number of `deliveries` it read and how many were `redelivered`, `gaveUp`, `failed`, or, in a dry run, `wouldRedeliver`. When it could not read the deliveries, a single line has the `error` and its `errorStatus`, logged as an error. `modelInvoked` is always `false`.
- `trim-after-trailers`: the `status` (`trimmed`, `would-trim` in a dry run, or `skipped`), the `headSha` it read, the `reason` it skipped the command, how many characters it cut off (`removedLength`), and the comment (`requestComment`) and its author (`requestAuthor`). No line holds any of the description, and a comment that is not the command gets no line. `modelInvoked` is always `false`.
- `update-agent-skills`: the `status`, the default branch's commit the update ran on (`baseSha`), the `skills` it added, updated, or removed, the `paths` it commits and the `ignoredPaths` it leaves out, whether it committed (`committed`), and the `pullRequest` with `pullRequestCreated`. When the sandbox could not clone the repository or update its skills, the `step`, the `exitCode`, and the end of the command's `output`. The schedule logs the eve `session` it started for each repository (`Agent skills update started`), or the `status` `no-lock-file`, and the session's own lines name the `session` too. `modelInvoked` is always `false`.

The [review size endpoint](#scoring-a-diff-before-opening-its-pull-request) is no job. Its lines name the `endpoint` (`review-size`), the `repository`, and the size of the body in `bytes`, with the `score` and the `label`, or the `error`: with its `status` when GitHub did not return a file, or the reason that `.chachamaru/review-size.yml` is invalid. A line names no `repository` until the bot has read that file there, because the caller can put anything in its place. A request that names no repository with the file, or whose body is over the limit, gets no line.

### Issue metadata

The bot fills in the type, the issue fields, the labels, and the milestone that an open issue lacks, whoever or whatever opened it. It reads what there is to choose from in GitHub each time, never changes a value an issue has, and creates no type, field, label, or milestone. What it decides, and how:

- **Milestone**: an issue without one gets one whenever the repository has an open milestone: the only one by rule, or one of several by the model's choice, which it cannot leave out.
- **Type**: one of the enabled issue types, by the model's choice, or the only one by rule.
- **Fields**: a field applies to the issue types it is pinned to in the organization's settings, and a field pinned to no type, nor to issues without one, applies to every issue. So pin a field that only some issues should have. The model has to choose an option for each single select field that applies, such as Priority or Effort. It fills in the others only when the issue tells the value, such as a date.
- **Labels**: the model adds the repository's labels that describe the issue, or none. It is never offered a label that a job of the bot uses (`ai-assisted`, `waiting-for-release`), one that states a decision, such as `wontfix`, or one whose name starts like a workflow state or an instruction to automation, such as `blocked`, `needs`, `status`, or `skip`; `isDescriptiveLabel` in `@publira/maintenance-policies` holds the rule. When an issue's descriptive labels change while the model answers, the bot leaves them alone.

It asks the model once for everything that needs judgment, and not at all when nothing does. The model, which `src/ai/models.ts` names, gets the definitions, the repository's name and description, the issue's title and body, up to 12,000 characters, and its related issues: the parent with the start of its body, and the title and metadata of up to five each of its sub-issues, the issues it is blocked by, the ones it blocks, and those its body mentions. An issue in another repository is included only when that repository is public. The issues' text is marked as data, and the model has no tools and no access to GitHub. The answers can only be options that GitHub defines, and the bot checks them again against definitions it reads after the model answered.

Right before each write, the bot reads the issue again and writes only what is still missing, so what a person or an integration set meanwhile stays. GitHub has no write that applies only to an unset value, so a change made in the moment between that read and the write can still be overwritten; field values and labels are added to the ones there are, never replaced as a set. Each kind is written on its own: when one fails, the others are still written. When the model fails, the bot writes only what the rules decide. It comments on no issue.

#### Reconciliation

An issue is completed when it is opened. Every six hours, the bot also looks through the open issues for ones that still lack a type, a milestone, or a single select field that applies, because the delivery was missed, a write failed, or the issue is older than this feature. It evaluates at most 25 issues in a run and starts none it might not finish before the function is stopped; each run starts with the recently opened ones and then at a random one of the others, so an existing backlog is filled in over several runs without further action, and issues that fail every time do not hold up the rest.

Labels and the other fields may rightly stay empty, and GitHub does not record that the bot decided so. A run therefore asks for them alone only for the issues opened in the six hours before it, which is once for each issue. An older issue that lacks nothing else is left as it is. A dry run asks no model here, since it would ask again about the same issues every six hours; the issues opened during a dry run show in the log what the model proposes.

### Renovate approval

Each time a Renovate pull request moves to a new head, such as when Renovate rebases it, the bot evaluates the head anew and submits a new approval of it, since an approval is bound to the commit it was submitted for. Once it has submitted one, it minimizes its own reviews submitted before it as outdated, so the timeline shows the latest approval in full and the earlier ones stay readable when expanded. It leaves other people's reviews as they are. A failure to minimize is logged and leaves the approval standing.

### Renovate auto-merge

The bot can also have GitHub merge the Renovate pull requests it approved. This is off unless `RENOVATE_AUTO_MERGE` is `true`. Turning it off leaves approval as it is, and the bot takes back any auto-merge it enabled at its next evaluation, within the hour.

When it is on, the bot enables GitHub's auto-merge for the head it approved, and GitHub then merges the pull request or adds it to the merge queue. If the pull request can already be merged, the bot adds it to the merge queue or merges it at that head. It does this only where:

- the base branch's rulesets require an approving review and dismiss approvals on a push. Classic branch protection is not read, because that needs the Administration permission;
- the repository allows auto-merge; and
- the pull request leaves `.github/workflows/` unchanged, since merging such a change needs the Workflows permission, which the App does not have.

### Dev Container lock files

Renovate's devcontainer manager bumps a Feature's reference in `devcontainer.json` but leaves `devcontainer-lock.json` on the old version, which the Dev Container CLI then rewrites on every build. Each time the bot evaluates a Renovate pull request for approval, whether from a webhook or the hourly sweep, it first compares each `devcontainer.json` it changes (`.devcontainer/devcontainer.json`, `.devcontainer/<name>/devcontainer.json`, or `.devcontainer.json`) with the merge base. For each Feature whose tag changed, it replaces the entry in the lock file beside it with what `devcontainer upgrade` writes: the new reference, the version the Feature's metadata declares, and the digest of its manifest, read anonymously from its registry. The other entries, their order, and the formatting stay, and the bot commits only when the file differs from the branch's, on top of the head and only as a fast-forward. A head that the bot commits to, or would in a dry run, is neither approved nor merged; the commit's push is evaluated instead.

The bot leaves the pull request alone, and logs why, when a Feature was added or removed rather than bumped, its dependencies changed, its registry cannot be read, or the lock file is not as the CLI writes it. Renovate may discard the commit when it rewrites the branch, which the organization's preset lets it do, and the next push brings it back. Approval accepts the bot's signed commit on top of Renovate's, as long as it changes only the lock files beside the configurations the pull request changes.

### Sandbox sessions

Three jobs run commands of a repository or of third parties: the [regeneration of generated output](#generated-output), the [lint fixes](#lint-fixes), and the [agent skills update](#agent-skills-updates). Each runs in an [eve](https://eve.dev/) session of its own, one for each head, or for each repository in case of the skills update, so it outlives the function of the webhook delivery or the schedule that starts it, which goes on without waiting. While a session runs, a redelivered event or the sweep starts no second one for the same work. The session ends once the job is done. eve keeps a session's record as the Vercel project's workflow data; for a lint fix that needs a model, it holds what the model read of the repository's files.

The commands run in the session's own Vercel Sandbox, which eve deletes when the session ends, on eve's Ubuntu image with four vCPUs and the 8 GB of memory they bring. The sandbox fetches a public repository anonymously, and a private one with an installation token that can only read that repository's contents, expires within an hour, and is not stored in the sandbox. It holds no other credential: the bot reads the changed files back and writes the commit, the pull request, and the comments from the app runtime.

The project allows a Vercel Function 800 seconds, and one function runs a job's commands, or, in a lint fix, those before the model and another those after it. The time limits of each job, below, fit in that. When a function is stopped in between, the bot leaves the head or the repository as it is, and a later run, such as the next sweep, starts over; it ends a session left behind that way first, once more than those 800 seconds have passed.

### Generated output

Renovate updates a code generator's version, such as a pinned `buf` plugin or a tool version in a workflow, but cannot run the generator, so a release that changes the generated code leaves the pull request failing the repository's check of that code. The bot regenerates the output on such a pull request in a repository that declares how in `.chachamaru/regenerate.yml` on the pull request's base branch; it leaves every other repository alone. publira/publira's declaration:

```yaml
# yaml-language-server: $schema=https://chachamaru.publira.dev/schemas/regenerate/v1.json
# The files whose change by Renovate calls for a regeneration.
triggers:
  - buf.gen.yaml
  - .github/workflows/ci.yml
# The workflow whose top-level `env` block, read at the pull request's head,
# is passed to `setup` and `command`: the versions CI verifies the output with.
workflowEnv: .github/workflows/ci.yml
# Install the generators. `~/.local/bin` is on the PATH.
setup:
  - curl -fsSL --retry 5 "https://github.com/go-task/task/releases/download/v${TASK_VERSION}/task_linux_amd64.tar.gz" | tar -xz -C "$HOME/.local/bin" task
  - curl -fsSL --retry 5 "https://github.com/sqlc-dev/sqlc/releases/download/v${SQLC_VERSION}/sqlc_${SQLC_VERSION}_linux_amd64.tar.gz" | tar -xz -C "$HOME/.local/bin" sqlc
  - curl -fsSL --retry 5 -o "$HOME/.local/bin/buf" "https://github.com/bufbuild/buf/releases/download/v${BUF_VERSION}/buf-Linux-x86_64" && chmod +x "$HOME/.local/bin/buf"
# Regenerate, at the repository's root.
command: task gen
# The generated output: the only paths the bot commits.
paths:
  - server/internal/proto/gen/**
  - server/internal/db/gen/**
  - packages/api-client/src/gen/**
```

A pattern is a path from the root, or a directory and everything under it with a trailing `/**`. `setup`, `workflowEnv`, and the [time limits](#time-limits) are optional; the paths cannot match anything under `.github/workflows/`, which the App cannot write, so `.github/**` is refused too. The bot reads the declaration from the base branch, so a pull request cannot widen what the bot commits, and an invalid one leaves the pull request alone with the reason in the log.

The bot serves the declaration's JSON Schema at `https://chachamaru.publira.dev/schemas/regenerate/v1.json`, from the deployment that parses the declaration. With the `yaml-language-server` comment at the top, as above, an editor completes and validates the file, and a CI tool such as `check-jsonschema` can check it. JSON Schema cannot express the rules for the patterns, the paths under `.github/workflows/`, the [time limits](#time-limits)' total, or how the [targets](#several-targets)' paths and triggers may meet, so the schema states them in its descriptions, and the bot's parser stays the authority. `v1` is the schema's major version, raised only for a change that makes a valid declaration invalid, such as a removed or renamed field, so a declaration keeps the version it was written for.

#### Several targets

A repository whose generated output comes from more than one toolchain declares each as a named target under `targets`, with the fields above:

```yaml
targets:
  codegen:
    triggers:
      - buf.gen.yaml
      - .github/workflows/ci.yml
    workflowEnv: .github/workflows/ci.yml
    setup:
      - ...
    command: task gen
    paths:
      - server/internal/proto/gen/**
      - server/internal/db/gen/**
      - packages/api-client/src/gen/**
  ios-packages:
    triggers:
      - mobile/pubspec.yaml
      - mobile/pubspec.lock
    command: ...
    paths:
      - mobile/ios/Runner.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved
      - mobile/ios/Runner.xcworkspace/xcshareddata/swiftpm/Package.resolved
```

A target's name is lowercase letters and digits, joined by single hyphens. A pull request runs every target whose triggers Renovate's commits change, each in a checkout and a home directory of its own and at the same time, and no other. They share the session's sandbox, so commands that write elsewhere, such as to a fixed path under `/tmp`, or listen on a fixed port can get in each other's way. Each target contributes only its own paths to the commit, so no two targets may declare paths that can match the same file, such as `gen/**` and `gen/api/**`. No target's triggers may match another target's paths either: the bot reads the triggers from Renovate's commits, never from its own, so a target triggered by another's output would never run. Run a generator that feeds another in the same target's command instead. A declaration that breaks either rule is invalid. A declaration without `targets` is read as one target named `default`.

The bot regenerates when Renovate opens a pull request that changes a trigger, reopens it, or pushes to it, and in the hourly sweep; a check or a status that completes leaves the head as that evaluation found it. An evaluation starts it after the Dev Container lock file sync, in a [session](#sandbox-sessions) for the head, and stops there. The session regenerates the output and then evaluates the rest, approval and auto-merge, itself, unless the bot's commit moved the head, whose push is evaluated instead. So a pull request is neither approved nor merged while its output may be out of date: an evaluation for another reason, such as a check that completes, stops too while the head's session runs, and the one that starts the session takes back the bot's auto-merge of an earlier head. The hourly sweep starts the regeneration and the [lint fix](#lint-fixes) of a head independently; the commit of whichever is done first is a new head, which the other leaves alone.

The bot reads the declaration at the current tip of the base branch, so a fix merged there takes effect on the open pull requests at their next evaluation, without a rebase; a change of the declaration in the pull request itself has no effect on it. A declaration newer than the head may call a script the head does not have yet. That fails as any other command does, and rebasing the pull request resolves it.

The setup and the command run the pull request's own code, as Bash scripts with `CI=true` and the workflow's `env` values. The sandbox fetches the head alone.

The bot commits the changes under each target's generated paths, with their file modes, in one commit on top of the head and only as a fast-forward, with the subject `chore(gen): regenerate for the updated generator versions`, each target's name and command in the body, and a `Regenerated-target` trailer for each target it completed, whose output it commits or found current; it logs any other path a target's command changed. It writes nothing when the output is current. On a head that is its own regeneration commit, it regenerates only the targets that the regeneration commits on top of Renovate's do not name, and starts no session when none remain; a commit from before targets, which names none, completed only the target named `default`, as a declaration without `targets` is read. When the fetch, a setup command, or the command of a target fails, it leaves that target's output alone, logs why and [comments on it](#failed-regenerations), still commits the other targets' output, and tries the failed target again in a later evaluation, such as the hourly sweep; the repository's CI still rejects stale output meanwhile. A head that the bot commits to, or would in a dry run, is neither approved nor merged; the commit's push is evaluated instead. Renovate may discard the commit when it rewrites the branch, and the next evaluation puts it back. Approval accepts the bot's signed commit as long as it changes only the paths of the targets the base branch declares whose triggers Renovate's commits change, even when the bot restored such a trigger and the pull request's diff no longer lists it.

#### Failed regenerations

The declaration is the repository's own, so its maintainers are the ones who can fix it. When a target's regeneration fails, the bot therefore comments on the pull request, with each failed target's name, the step that failed (the fetch, a `setup` command, or the `command`), its exit code, and the end of its output, without color codes. For a target whose regeneration stopped on an error of the bot instead, such as when the sandbox stopped, the comment only says so, and the log has the error.

A pull request gets one such comment, which the bot recognizes by a hidden marker. When a later head, or another attempt at the same one, fails, the bot updates the comment, unless it says so already. Once every target that was left has been regenerated, or a later head needs no regeneration, the bot minimizes the comment as resolved, and it shows the comment again if a regeneration fails after that. It writes nothing for a head the pull request no longer has. A failure to comment is logged and holds up neither approval nor auto-merge.

The comment quotes the output in a private repository too. Whoever can read the comment can read the repository, and the commands hold no credential that they could print: only the fetch of a private repository gets a [token](#sandbox-sessions), it ends before they start, and Git does not print it.

#### Time limits

Each setup command runs at most `setupTimeout` seconds and the command at most `timeout`, both 120 unless the declaration, or the target, sets them, in whole seconds. A repository whose generators take longer to install or to run declares what they need:

```yaml
# Each setup command may run 180 seconds, and the command 300.
setupTimeout: 180
timeout: 300
```

Together they may take at most 480 seconds, `timeout` plus `setupTimeout` once for each setup command; publira/publira's three setup commands and its command reach that with the defaults. A declaration over it is invalid, and the reason in the log names the field. The Git commands around them get 120 seconds more to fetch and check out the head and 90 to read the output back, so a regeneration takes at most 690 seconds, within the 800 seconds of the function that runs its [session](#sandbox-sessions). Fetching publira/publira's head, installing its three generators, and running `task gen` took about 10 seconds in Amazon Linux 2023, the system the bot used before eve's image. The limits apply to each target on its own, since the targets run at the same time.

### Lint fixes

An update of a linter or a formatter, or of a plugin the linter loads, can change what a repository's lint check accepts, so the Renovate pull request fails until someone applies the fix. A maintainer who commits it marks the branch as modified, and Renovate stops updating it; the bot's commit does not, because the organization's Renovate preset ignores the bot as an author. The bot applies the fix on a Renovate pull request in a repository whose root `package.json` at the pull request's head lists `ultracite` in `dependencies` or `devDependencies`, and declares pnpm or npm as its package manager. The repository declares nothing else.

The declaration is the top-level `packageManager` with an exact version, such as `pnpm@12.10.1`, which Corepack requires there, or `devEngines.packageManager`, with an exact version or a range and any `onFail`; a repository needs only one. When it has both, they have to name the same package manager. The bot skips the repository, and logs why, when it has neither, when they name different ones, when they name another package manager, when `devEngines.packageManager` is malformed, and when that is a list with no `packageManager` beside it, since Corepack does not read a list. It never guesses from a lock file. Corepack picks the version in the sandbox, so the bot changes neither the manifest nor the lock file.

The bot starts when a check run or a commit status on the head completed with a failure: when a check suite or a status of a Renovate branch fails, and in the hourly sweep. Which check failed does not matter, since check names differ between repositories. A pull request whose checks pass, or are still running, starts no sandbox.

The fix runs in a [session](#sandbox-sessions) for the head, which ends once the fix is settled.

In the session's sandbox, the bot checks out the head, installs the dependencies with `pnpm install --frozen-lockfile` or `corepack npm ci`, and runs `ultracite check` through `pnpm exec` or `corepack npm exec`, with `CI=true` and `NO_COLOR=1`. The tools still color their output in the sandbox, so the bot removes the color codes from the output of every command there before it logs it, comments it, or gives it to the model. When the check passes, another check failed, and the bot writes nothing. Otherwise it runs `ultracite fix` and `ultracite check` again. `ultracite fix` exits with 1 when findings remain that it does not fix, so only another exit code counts as a failed fix. ultracite also exits with 1 when a tool it runs is killed by a signal, such as oxlint aborting on a panic, and says so in its output, as `Error: Oxlint was killed by signal SIGABRT`. The bot reads that from the output of every check and of the fix and treats the command as failed, whatever its exit code, since what the tool would have found is unknown: it writes nothing, asks no model, and logs the tool and the signal.

The bot commits the files Git tracks that the fix changed, on top of the head and only as a fast-forward, with the subject `chore(lint): apply automatic fixes for the updated lint tools`, also when the check still fails after the fix and the bot does not commit a [model's fix](#findings-the-automatic-fix-leaves) of what remains. It refuses the whole fix, and logs the paths, when it changes a lock file (`pnpm-lock.yaml`, `package-lock.json`, `npm-shrinkwrap.json`), a `package.json`, or a file under `.github/`, and when the install or the first check changed a file Git tracks, such as through a lifecycle script, since the commit could not tell that change from the fix's. When the fix changes nothing and the check still fails, or when a check fails on a head that is the bot's own commit of lint fixes, automatic or a model's, the automatic fix is not enough, and the bot logs it as `unfixed` without running the fix again on that head. It leaves the pull request alone, and logs why, when the fetch or the install fails, or a tool is killed during the check or the fix; the log keeps the start of the command's output, where the tool's own message is, as well as its end. Approval and auto-merge do not wait for the fix: they refuse a head with a failed check anyway, and the push of the bot's commit is evaluated anew. Renovate may discard the commit when it rewrites the branch, and the next evaluation puts it back.

A pull request that fails for a reason other than lint starts a sandbox at each evaluation of its head, from a failed check suite or status and then from each hourly sweep, and writes nothing. Approval accepts the bot's signed commit with this subject as long as it changes none of the refused paths, and every check on the head still has to pass.

#### Findings the automatic fix leaves

A rule without an automatic fix, or one whose fix ultracite does not apply on its own, leaves findings that someone has to fix in the code. When `ultracite check` still fails after the automatic fix, the bot has a model fix them in the same sandbox, once for each head. It first cuts the sandbox off from the network: fixing and checking need none, and the model's calls run in the app runtime, not in the sandbox. The model gets only what the bot produces: the check's command and the end of its output, and the diff the automatic fix made against the head. Nothing anyone wrote on the pull request reaches it: not its title or body, the release notes, the commit messages, or the comments. It works on the checkout through eve's tools that run in the sandbox, `bash`, `read_file`, `edit_file`, and `write_file`. `edit_file` replaces exact strings in a file, so the model writes out only the lines it changes; `write_file` replaces a whole file, which the model is told to use only when the whole file has to change. The model runs through AI Gateway, and `src/ai/models.ts` names it, with its reasoning effort: the fixes are many small, bounded coding tasks, and the bot checks every result itself.

The model is told to confirm its changes by running the check on the files it changed only, with their paths added to the check's command, so that it does not spend its time on a run over the whole repository, which the bot makes after it anyway. Afterwards the bot's code, not the model, removes the files Git does not track that the model wrote, since the commit would leave them out, runs `ultracite fix` on the files the model changed, so that their formatting is the formatter's rather than the model's, runs `ultracite check`, and reads the diff against the head. It commits the model's changes together with the automatic fix's, on top of the head and only as a fast-forward, with the subject `chore(lint): fix findings for the updated lint tools` and the trailer `Assisted-by: Chachamaru:<model>`, which gets the pull request labelled `ai-assisted`, only when the check passes and the diff

- changes no lock file, `package.json`, file under `.github/`, or lint configuration (`oxlint.config.*`, `oxfmt.config.*`, `.oxlintrc*`, `.oxfmtrc*`, `.prettierignore`), and
- adds no line that turns a finding off: `eslint-disable`, `oxlint-disable`, `oxfmt-ignore`, `prettier-ignore`, `biome-ignore`, `@ts-ignore`, `@ts-expect-error`, or `@ts-nocheck`.

Otherwise, and when the model's run fails, such as on an error from AI Gateway, it commits the automatic fix alone, as above, once it has checked that the sandbox returns the files as the automatic fix left them, and comments on the pull request once for the head, with the reason and the end of the check's output after the automatic fix, so a maintainer sees from the pull request that it needs them. The comment also records the attempt: the bot does not give the model a head with that comment again, or a head that is the model's commit. Once it posts the comment for a head, the bot minimizes its comments on the earlier heads as outdated, and once it commits a fix that passes the check, automatic or the model's, all of them. It does so only while the pull request's head is still that head or its commit, so a run that a newer head overtook leaves alone the newer head's comment, which may be older than its own. A failure to minimize them is logged, and the comment or the commit stands. A tool killed during the fix or the check after the model's changes fails the job instead, as during the checks before: the bot commits nothing, not the automatic fix either, and does not comment, so the head does not count as tried; the log still says the model ran, and what it changed. Approval never accepts the model's commit, so the bot neither approves nor auto-merges a pull request with one; a maintainer reviews it. In a dry run, the model still runs, and the bot logs what it would commit, without commenting.

In the sandbox, the fetch takes at most 60 seconds, the install at most 120, and each run of ultracite at most 120. With four vCPUs, fetching publira/publira's head and installing its dependencies took about 10 seconds, and each run of ultracite 51 to 64. The model takes at most 100 steps, and starts none after 300 seconds, so it can run the check more than once and write out several files; a command of its own is stopped after 60 seconds. What it changed by then is checked like a finished fix, for which `ultracite fix` on the files it changed gets at most 30 seconds. Each step is a request to AI Gateway, which eve makes again after an error that may pass, such as a rate limit.

### Release age exemptions

pnpm refuses to install a version published less than `minimumReleaseAge` ago, one day by default, unless `minimumReleaseAgeExclude` in `pnpm-workspace.yaml` exempts it, so a Renovate pull request that updates to such a version fails every job that installs until the day is over. Some updates should not wait: an urgent one, such as a security fix, or one whose version has to match something published elsewhere, such as the Playwright packages, which the organization's Renovate preset raises as soon as they are published to keep them in step with the Playwright browser image.

The bot reads this from the [lint fix](#lint-fixes)'s install, so it covers the repositories that the lint fix runs in. When `pnpm install --frozen-lockfile` fails with `ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION`, the bot reads each version pnpm refused, with its publish time, from pnpm's output, which names the dependencies the update pulls in too, such as `playwright-core` beside `playwright`. When pnpm rejected an entry for another policy as well, or names one the bot cannot read, the bot leaves the pull request alone and logs why.

It then comments on the pull request, once for the head, naming the entries it would add, such as `playwright@1.64.0`, and when pnpm would install each without one: its publish time plus the `minimumReleaseAge` of the head's `pnpm-workspace.yaml`. It adds nothing on its own. A maintainer approves with a reply that mentions the bot and says to add them; `@chachamaru-bot add` is enough. The reply counts only when:

- outside quoted lines, it mentions `@chachamaru-bot` and has the word `add`, and the bot reads nothing else in it;
- its author can write to the repository, read from their permission on it; and
- the bot's question for the pull request's current head was posted before it and still asks for entries that the head's `pnpm-workspace.yaml` does not list and whose versions are still inside the window.

A reply that fails any of these changes nothing, and the log says why. The bot [reacts](#acknowledging-commands) to one by a maintainer that follows its question for the head, even when the entries are no longer needed. On an approval, the bot records it in its question, adds the entries still needed at the end of `minimumReleaseAgeExclude`, under a comment that says why they are there and links the approving reply, and commits them on top of the head and only as a fast-forward, with the subject `chore(deps): exempt <packages> from minimumReleaseAge`. No model takes part, so the commit has no `Assisted-by` trailer. The entries pin exact versions and the comment describes only them, so the daily cleanup of expired entries removes both once the versions are old enough. A list the bot cannot add to, such as one in flow style, is left as it is, and the log says why.

Renovate may discard the commit when it rewrites the branch. The approval holds for the pull request: when a new head's install fails for versions that an approved question all names, the bot commits the entries again without asking, and when the versions changed, it asks again. Once it posts a question, it minimizes its questions on the earlier heads as outdated, and once it commits the entries, all of them. Each evaluation of the pull request, such as the hourly sweep, also minimizes a question for a head the pull request no longer has, or whose versions have all left the window: the pull request then installs without the entries once Renovate rebases it. A head that the bot commits to, or would in a dry run, is neither approved nor merged; the commit's push is evaluated instead.

Approval does not accept the bot's commit of the entries, so the bot neither approves nor auto-merges a pull request with one: the commit changes which versions pnpm installs, which the maintainer who asked for it reviews with the rest of the pull request. In a dry run, the bot logs the question and the commit it would write, and writes neither.

### Agent skills updates

Every Monday at 00:00 UTC the bot refreshes the agent skills vendored in each repository it is installed on whose default branch has a `skills-lock.json` at its root. A repository opts in by committing that file, which `npx skills add` writes.

The update runs `npx --prefix /tmp -y skills@<version> update -p -y` in the cloned repository, which downloads the skills from their sources and runs third-party code, so it runs in a [session](#sandbox-sessions) for each repository, whose sandbox clones the default branch shallowly. The skills CLI's version is pinned in `src/jobs/update-agent-skills.ts`, and Renovate updates it.

The `--prefix` has npm take `/tmp`, which holds no `package.json`, for its project instead of the repository. Otherwise npm refuses to run the skills CLI (`EBADDEVENGINES`) when the repository's `devEngines` name another Node.js version than the sandbox's. The update runs none of the repository's code, so it does not need that version. The skills CLI still runs in the repository and updates its project skills.

The bot commits only the changes under `.agents/skills/`, `.claude/skills/`, and `skills-lock.json`, with their file modes, so symbolic links and executables stay as they are, and logs any other path the update touched. It commits them to the `chachamaru/update-agent-skills` branch on top of the default branch and opens a pull request titled `chore(skills): update agent skills`, which lists the changed skills from the lock file and asks the reviewer to read the instruction changes. It neither approves nor merges the pull request: a skill changes what agents do, so a person reviews it.

When the update changes nothing, the bot writes nothing. While the open pull request holds the same skill files, it leaves the branch as it is, even once the default branch moved on; when the skills changed upstream again, it moves the branch to a new commit on the current default branch. When the clone or the update fails, it leaves the repository alone and logs why.

The clone takes at most 60 seconds, and the update at most 120; a shallow clone and an update of publira/publira took about 30 seconds together.

### Closing completed issues

The bot closes an issue as completed once it has at least one sub-issue and all of them are closed, whatever their reason, and comments that it did so. It decides from the sub-issue structure alone, not from labels. It evaluates the parent when a sub-issue is closed and when a sub-issue is removed from it. The bot's own close of a parent is delivered as an event too, so the parent's parent is evaluated in turn.

A sub-issue can live in another repository than its parent. The bot closes a parent only in a repository the App is installed on. It leaves an issue that is already closed as it is, so one reopened by hand stays open until a sub-issue is closed or removed again. The exception is an issue the bot closed itself: if its comment is missing, such as after posting it failed, the next evaluation of the issue posts it.

### Starting parent issues

The bot moves an issue to In progress once one of its sub-issues is started: In progress, In review, or Done, which GitHub groups as the `started` and `completed` status categories. A sub-issue closed as not planned or as a duplicate did no work toward its parent, and does not count. It evaluates the parent when a sub-issue's status changes to one of those, and when a sub-issue already started is added to it. The bot's own change of a parent's status is delivered as an event too, so the parent's parent is evaluated in turn.

A parent only moves forward: the bot changes it only while it is open and in the backlog, to do, or without a status, and leaves one already In progress or In review, or closed, as it is, so a status set by hand stays. A parent whose sub-issues are all closed is left to the close. Setting an open status reopens a closed issue, and GitHub cannot make the write depend on the issue still being open, so a close that another delivery makes between the bot's read and its write is undone; the bot therefore evaluates the close again after every evaluation of the start, and closes the parent once more if its sub-issues are all closed by then. It does so even when it left the parent, so that a redelivery, which finds the parent already In progress, still closes one that a failed evaluation left reopened. As with closing, a parent in another repository is changed only when the App is installed on it. Issue statuses are in public preview; where GitHub does not save the status, such as in a repository without them, the bot logs the parent as left.

### Clearing waiting-for-release

An issue labelled `waiting-for-release` ships in a release after the one that carries its prerequisite. The label is applied once the prerequisite's pull request is merged into the default branch, which every release is cut from. When a repository publishes a release, the bot takes the label off every open issue of that repository that carries it, and comments with the release, since taking a label off notifies no one. It skips a prerelease and leaves the label for the next release that is not one, because a release has to keep working beside the release before it, prereleases aside.

Since the label is applied after the prerequisite is merged, the default branch as it was when the label was applied holds the prerequisite. The bot reads when the label was last applied from the issue's `labeled` events, takes the default branch's newest commit made by then, by commit date, which for a pull request GitHub merges is when it merged, and takes the label off only when the release's tagged commit is that commit or contains it, which covers a release tagged on the prerequisite's own merge. It leaves the label on any other issue, such as one whose prerequisite was merged between the tag and the publication, which the release does not carry, and the next release takes the label off. The bot comments before it takes the label off, and only once for each time the label was applied, so a redelivered event changes nothing that is already done. An issue that fails is logged, and the other issues still go on.

### Releasing stale claims

Whoever takes on an issue assigns themselves and sets it to In progress, and everyone else leaves it alone. When a contributor moves on, or an agent session ends without a pull request, the issue goes on claiming work that nobody is doing. Every day at 01:00 UTC, the bot looks for such issues: open, with at least one assignee, In progress, with no open pull request, drafts included, that will close them, and without any activity for 7 days. The job applies wherever issue statuses exist, without anything to turn on in a repository. An issue with sub-issues is left alone, since its status [follows theirs](#starting-parent-issues), and so is one in a repository without issue statuses.

The bot first comments on the issue. It mentions the assignees, asks them to say that they are still working on it or to release it, and names the day, 7 days later, on which it will release the issue itself. When the issue has still seen no activity on that day, the bot comments that it releases it, removes all of its assignees, and sets the status back to Backlog, the one a new issue gets.

Any activity answers the bot: a comment, a change of the assignees, the status, or anything else about the issue, or an update of a pull request that refers to it, such as a push. The wait then starts over, and an issue that is quiet for 7 days again gets a new comment with a new day, so the bot never releases an issue on a day it did not name. A hidden marker in the comment holds the time of the last activity before it, which identifies the claim, so the same claim is asked about once, and a later one gets a comment of its own. GitHub's timeline of an issue has no entry for a change of status, so the bot takes the issue's last update for activity too, unless it is within 10 seconds of its own comment on the claim. It reads the edits of the description and of the comments by themselves, so one made in that time still counts. A change by the bot's other jobs therefore counts as activity as well, which can only delay a release.

The comment on a release comes before the release, so a release that failed is made by the next run, without a second comment. The bot reads the issue once more in between, and leaves it to whoever acted meanwhile. The assignees and the status are changed in one request, which GitHub applies in full or not at all. As in the [reconciliation of issue metadata](#reconciliation), a run evaluates at most 25 issues and starts none it might not finish before the function is stopped. It begins with the issues unchanged for days, at a random one, and goes on with the others, among which is an issue whose release failed after its comment. So a backlog takes several runs, and a release can come later than the day named, but never earlier.

### Labelling agent-assisted pull requests

The bot gives a pull request the `ai-assisted` label when any of its commits carries an `Assisted-by:` trailer, matched case-insensitively as trailer tokens are, and takes the label off when none does, so a force-push that drops the agent commits drops the label too. GitHub lists at most 250 commits of a pull request, so the bot keeps the label on a longer one whose listed commits have no trailer. It evaluates a pull request when it is opened, marked ready for review, or pushed to, and leaves a draft alone until it is ready. It reads the labels from the API rather than from the event, and adds the label only in a repository that defines it and has not archived it.

### Labelling the review size

A diff's line count says little about how much review a pull request needs: a lock file refresh and a rewrite of the session handling can have as many lines. The bot gives a pull request one label from `size/xs` to `size/xl` for its expected review load, so that a reviewer can sort the queue by it. The label gates nothing.

The bot labels the pull requests of a repository that declares what its files weigh in `.chachamaru/review-size.yml` on the default branch, and leaves every other repository alone. To turn the label on, a repository adds the file and defines the five labels below. For example:

```yaml
# yaml-language-server: $schema=https://chachamaru.publira.dev/schemas/review-size/v1.json
# The first entry that matches a file gives its coefficient; any other file weighs 1.
weights:
  # Lock files: written by a tool, read by nobody.
  - coefficient: 0
    paths: [pnpm-lock.yaml, mobile/pubspec.lock]
  - coefficient: 0.3
    paths: ["**/*.md"]
  - coefficient: 0.5
    paths: ["**/*_test.go", "e2e/**"]
  # Contracts.
  - coefficient: 1.5
    paths: ["proto/**", "db/migrations/**"]
```

- `weights`: the entries, in order. The first one that matches a file decides, so put a specific kind of file above the kind that would otherwise take it. With an empty list, every file weighs 1.
- `coefficient`: what each significant line of a matching file adds to the score, 0 or more.
- `paths`: paths from the repository's root, as in [`.chachamaru/regenerate.yml`](#generated-output) and unlike in `.gitattributes`: `pnpm-lock.yaml` matches only the one at the root, and `**/pnpm-lock.yaml` the ones in every directory, the root included. `*` matches any characters within a name, `?` a single one, and `**`, as a whole segment only, any number of directories. Every other character stands for itself, so `app/[locale]/**` needs no escape. A path has no slash at either end; a directory ends in `/**`. YAML needs quotes around a path that starts with `*`.

The score is the sum over the changed files of the file's coefficient times its significant lines. Added and removed lines both count, except blank ones, ones with nothing but delimiters, such as `});`, and ones with nothing but a JSX tag without attributes. The files that the root `.gitattributes` of the default branch marks as `linguist-generated` or `linguist-vendored` weigh 0, whatever the declaration says. Only the coefficients are the repository's to choose: the formula and the scores the labels stand for are the same in every repository, so that a label means the same too.

| Label     | Score      |
| --------- | ---------- |
| `size/xs` | up to 60   |
| `size/s`  | up to 200  |
| `size/m`  | up to 600  |
| `size/l`  | up to 1600 |
| `size/xl` | above 1600 |

A pull request that changes the declaration or `.gitattributes` is scored by the default branch's, so it cannot change its own score. An invalid declaration is never scored with a fallback: the bot adds no label and logs the reason, and it [requests changes](#reviewing-the-bots-configuration-files) on a pull request that would merge one. The JSON Schema that the `yaml-language-server` comment names completes and validates the file in an editor. It cannot express the rules for `paths`, which its descriptions state, so the bot's parser stays the authority. `v1` is its major version, raised only for a change that makes a valid declaration invalid.

The bot evaluates a pull request when it is opened or marked ready for review, and leaves a draft alone until then. A push does not change the label, which is a snapshot of the moment the review was asked for. A `size/*` label the pull request already carries stays, because the author's judgment counts for more than the score. `gh pr create --label` adds its label a moment after it opened the pull request, so the bot waits 30 seconds and reads the labels again before it adds one. It adds the label only in a repository that defines it and has not archived it. For a file whose patch GitHub leaves out, such as an oversized one, it counts every added and deleted line, and it leaves alone a pull request with more files than GitHub lists, 3,000.

#### Scoring a diff before opening its pull request

`POST /review-size` answers the score, the label, and what each file adds, for the diff in the request's body and the repository in the `repository` parameter, which needs the same `.chachamaru/review-size.yml`. The job and the endpoint use the same function, so they agree on the same changes:

```sh
git diff origin/main...HEAD | curl -fsS --data-binary @- "https://chachamaru.publira.dev/review-size?repository=publira/publira"
```

```json
{
  "files": [
    {
      "file": "server/main.go",
      "significantLines": 12,
      "coefficient": 1,
      "score": 12
    }
  ],
  "label": "size/xs",
  "score": 12
}
```

It refuses a request with a JSON `error`, which `curl` prints with `--fail-with-body` in place of `-f`:

| Status | Reason |
| --- | --- |
| `400` | The repository is missing or malformed, or the body is not the output of `git diff`, such as a colored one. |
| `404` | The repository has no `.chachamaru/review-size.yml` on its default branch, does not exist, or does not have the App installed. The answer does not tell which. |
| `413` | The diff is over 4 MB. A Vercel Function takes at most 4.5 MB. |
| `422` | The repository's `.chachamaru/review-size.yml` is invalid. The bot's log has the reason, which can quote the file. |
| `502` | GitHub did not return `.chachamaru/review-size.yml` or `.gitattributes`. |

A diff that large is mostly lock files or generated output, which score 0, so leave them out and the score stays the same: `git diff origin/main...HEAD -- . ':(exclude)pnpm-lock.yaml'`. The job has no such limit.

The endpoint asks for no credentials, because it changes nothing and answers only for a repository that has the file. A private repository that adds the file therefore lets anyone who names it learn that it exists and what a path weighs there.

For a minute, the endpoint keeps what it read, and that a repository has no declaration, for up to 1,000 repositories, so that repeated requests do not use up the App's rate limit. A name it has not seen in that minute still costs a request to GitHub. Limit the requests themselves in the Vercel project's Firewall, before you deploy the endpoint or announce it: add a rate limit rule for the path `/review-size`, counted by IP address. No setting in this repository creates that rule. The endpoint logs no part of a diff, not even a path in it.

### Requests for changes

The bot requests changes on an open pull request on three grounds: its description does not [disclose the coding agents](#reviewing-agent-disclosures) that its commits do, its title and description [would not pass commitlint](#checking-the-squash-commits-message) as the squash commit, or it leaves one of [the bot's configuration files](#reviewing-the-bots-configuration-files) invalid. Fixed rules decide all of them. They apply whoever the author is, except that Renovate's pull requests are held to the last one only.

One request stands at a time, for all grounds together, because GitHub counts only the last review of one reviewer: with a request for each, dismissing one could lift the other. The bot updates the request when a ground comes, changes, or goes, and dismisses it, with the reason, once none is left. It then minimizes the dismissed request as resolved, so that the timeline shows only what still needs attention; when that fails, the request stays dismissed, and the next evaluation that passes tries again. A request that still stands is never minimized. The bot recognizes its own by its login and a hidden marker, touches no other review, and never approves on these grounds.

It evaluates a pull request when it is opened, reopened, marked ready for review, or pushed to, and when its title or description is edited, and leaves a draft alone until it is ready. When GitHub does not list every commit, as with more than 250, or every changed file, as with more than 3,000, or does not show how the repository squashes, the bot logs that and leaves what the request says on that ground as it is. It cannot request changes on a pull request it opened itself, and leaves those alone.

The dismissal needs the Pull requests permission and, on a base branch that restricts who can dismiss reviews, the App among those allowed to. When GitHub refuses it, the bot logs `Request for changes evaluation failed` as an error with the `status`, and the request keeps blocking. A maintainer can dismiss it on the pull request, or fix the App's access and then redeliver the event or edit the description. A request that a maintainer dismisses while a ground remains comes back at the next evaluation.

### Reviewing agent disclosures

A squash merge takes the pull request's description as the commit message, so an `Assisted-by:` trailer that only the commits carry is lost. The bot [requests changes](#requests-for-changes) while the trailers that end the description disclose other agents or models than the commits do. It looks only at a pull request with at least one commit that has the trailer; without one, a disclosure in the description is left alone, and a force-push that removes the last such commit settles the request.

It compares the distinct values of the commits' trailers with those of the description's last paragraph, which has to follow a blank line and hold nothing but trailers. The order, repeated values, the case of the key, line endings, and blank lines at the end do not matter; two models of one agent are two values, and an agent without a model is a value of its own. An example in prose or in a code block does not count. The review says which disclosures are missing, misplaced, or not in any commit, and shows the lines to copy. The bot edits the description only when a maintainer tells it to [trim it](#trimming-a-description-after-its-trailers); the review names that command when it would correct the description as it is, and only then.

Renovate's pull requests are left alone, whoever made their commits: Renovate rewrites its descriptions, so a disclosure added to one does not last. The squash commit of such a pull request therefore discloses an agent only when whoever merges it adds the trailer. Its commits still do, and so does the [`ai-assisted` label](#labelling-agent-assisted-pull-requests).

### Checking the squash commit's message

A squash merge writes a commit that no `commit-msg` hook ever sees. The bot therefore [requests changes](#requests-for-changes) while the message GitHub would take for that commit does not pass [`@publira/commitlint-config`](https://github.com/publira/commitlint-config/tree/main/packages/commitlint-config#readme): the title with the number GitHub adds, such as ` (#123)`, a blank line, and the description. The review shows that header and lists what commitlint reports with the names of the rules. The number counts toward the limit of 100 characters.

It checks a repository that

- lists `@publira/commitlint-config` among the `dependencies` or `devDependencies` of its root `package.json` on the default branch; and
- allows squash merges and takes the pull request's title and its description for them (`PR_TITLE` and `PR_BODY`). With another setting, the title or the description is not the commit's.

The bot applies the version of the preset that its own `package.json` pins, whatever version the repository is on, and none of the overrides in the repository's commitlint configuration, which is code that the bot does not run. Like commitlint, it checks no message the preset ignores, such as a title that starts with `Revert "`, and does not ask for a rule that only warns. A message without an `Assisted-by` trailer passes; whether the trailers match the commits' is for the [review of the disclosures](#reviewing-agent-disclosures). GitHub wraps the description and can add co-authors when it merges, and whoever merges can edit the message; the bot sees none of that.

Renovate's pull requests are left alone: their titles come from the organization's preset, and a request for changes would keep them from being [approved](#renovate-approval) and [auto-merged](#renovate-auto-merge).

### Reviewing the bot's configuration files

A repository configures the bot with [`.chachamaru/regenerate.yml`](#generated-output), [`.chachamaru/review-size.yml`](#labelling-the-review-size), and [`.chachamaru/branch-cleanup.yml`](#inactive-branch-cleanup). The jobs read them from the base or the default branch and skip an invalid one, which only the log tells, so a typo that is merged turns a feature off silently. The bot therefore [requests changes](#requests-for-changes) while a pull request changes one of these files and leaves it invalid.

It reads each file at the head with the parser of the job that uses it, so that the review and the job agree, and runs nothing from the pull request. The review names the file, quotes the parser's reason, and links the file's JSON Schema. A file over 64 KiB counts as invalid without being parsed. Deleting a file turns its job off on purpose, and is no ground. A file that is invalid on the base branch already is no ground either, unless the pull request changes it.

A file under `.chachamaru/` that the bot does not know, such as `regenerate.yaml`, blocks nothing, since a later version of the bot may read it. The bot names it in a comment, one for each pull request, which it edits when a push changes which such files there are. It looks at the same events, except for an edit of the title or the description.

### Acknowledging commands

When a maintainer gives the bot a command in a comment, the bot reacts to that comment with 👀 before it does anything else. The reaction means that the bot received the command, and nothing more: not that it carried the command out, nor that it approved anything. It stays when the bot then finds nothing to do, refuses, or fails, and the log says which.

The commands are [`approve`](#approving-on-a-maintainers-command), [`trim-after-trailers`](#trimming-a-description-after-its-trailers), [`status`](#asking-for-the-status), and the reply that approves a [release age exemption](#release-age-exemptions). A comment that gets no reaction did not count as one: it is not the command as described there, its author cannot write to the repository, or, for the reply, no question of the bot for the head of an open Renovate pull request precedes it. A dry run adds no reaction either.

GitHub keeps one such reaction from the bot on a comment, so a redelivery adds no second one. When GitHub refuses the reaction, the bot logs a warning and carries the command out all the same.

### Asking for the status

A maintainer can ask the bot what it makes of a pull request, such as why it did not approve one of Renovate's, without opening the logs:

```text
@chachamaru-bot status
```

What counts as the command, and who can give it, is the same as for an [approval](#approving-on-a-maintainers-command). The bot answers on any pull request, a draft or a closed one too, in one comment, which it recognizes by a hidden marker and updates when the command is given again. The answer names the head and the time it evaluated, and is not kept up to date; give the command again for that. When the head moves while the bot evaluates it, the bot starts over.

The bot evaluates the jobs that decide by fixed rules, without a sandbox or a model, as in a dry run, so the command writes nothing but the reaction and the answer. The answer lists each with the `status` and the reason that its [log](#logs) lines hold, a `would-` status included:

- on a Renovate pull request, the [approval](#renovate-approval) on a precedent, with the failed condition and its detail or with the precedent, and the [auto-merge](#renovate-auto-merge);
- the [request for changes](#requests-for-changes): whether one stands, and what the bot finds on each of its grounds;
- the [review size](#labelling-the-review-size): the score and its label, also when the pull request has a label already, or why there is none; and
- whether the bot's approval of the head stands, and whether it rests on a precedent, a [command](#approving-on-a-maintainers-command), or [Codex's code review](#approving-on-codexs-code-review).

It does not evaluate the sync of the Dev Container lock files, the regeneration of generated output, lint fixes, or release age exemptions, and says when the bot does on a Renovate pull request.

The answer quotes nothing that anyone wrote on the pull request, and shows names that others chose, such as a check's, as code. It does not name another repository that is private: it says that there is a pull request in one, and the log of the approval names it. An invalid [configuration file](#reviewing-the-bots-configuration-files) is named without the parser's reason, which the request for changes quotes.

### Trimming a description after its trailers

Some tools append a footer of their own to a description, below its `Assisted-by` trailers, which then no longer end it. When a maintainer comments on the pull request, the bot deletes everything below the trailers:

```text
@chachamaru-bot trim-after-trailers
```

**It deletes the whole rest of the description, whatever it is and whoever wrote it**, not only a footer: the bot does not look for a certain tool's text. It keeps the block of trailers, with its other trailers, and everything above it as they are, and never adds or changes a trailer. GitHub keeps the earlier text in the description's edit history.

What counts as the command, and who can give it, is the same as for an [approval](#approving-on-a-maintainers-command). The bot trims the description of an open pull request that is not a draft, by the rules of the [review](#reviewing-agent-disclosures), and only when the result passes that check. It changes nothing, and logs why, when:

- the description passes the check already, Renovate opened the pull request, no commit discloses an agent, or GitHub does not list every commit, as with more than 250;
- no paragraph of the description consists of trailers with exactly the disclosures of the commits, or several do. One in a code block, or inside an HTML comment or an element that is not closed above it, such as `<details>`, does not count;
- another `Assisted-by` trailer, or nothing but other trailers, such as a `Signed-off-by` in a paragraph of its own, follows the block; or
- the description was edited after the comment, or in the same second, or the head moved while the bot read the pull request.

A comment therefore trims a description once at most, since the bot's own edit is one after the comment: a redelivery does not remove what was added later. Comment again to trim it again. GitHub cannot make an edit conditional on the description being unchanged, so one saved in the moment between the bot's last read and its write is lost from the description, but not from its edit history.

The command changes no review and approves nothing. The edit leads to the same evaluation as anyone's: the bot takes back its [request for changes](#requests-for-changes) for the disclosures once they match, and looks again at [Codex's code review](#approving-on-codexs-code-review).

### Approving on a maintainer's command

The bot approves an open pull request that is not a draft, whoever opened it, when a maintainer comments on it:

```text
@chachamaru-bot approve
```

The command has to be the whole comment, written on the pull request's conversation, except for a footer below it, which some tools append to the comments they post: the bot ignores everything from a blank line followed by a thematic break, such as `---`, whatever it says, so do not put a remark there that takes the command back. A command that is quoted, shown as code, part of a longer text, or left in a review or by a bot account does nothing, and so does an edit that turns a comment into one. The commenter has to be able to write to the repository, and may be the pull request's author, whose own approval GitHub refuses. The bot cannot approve a pull request it opened itself; leave that to another reviewer.

The approval is a review by the App of the head the command was given for, and names the maintainer and links the comment. It does not mean that anyone reviewed the changes: the bot checks nothing about them, and the required checks, the other reviews, and the merge stay GitHub's to decide. It dismisses no other reviewer's review and resolves no thread. The bot refuses, and logs why, when:

- the head was pushed after the comment, or in the same second, or GitHub does not tell when it was pushed;
- the bot's own request for changes is outstanding, or the pull request would lead to one, for its description's `Assisted-by` trailers, the message of its squash commit, or an invalid configuration file; see [Requests for changes](#requests-for-changes). An approval would override it, since GitHub counts only the last of the two from one reviewer. Fix what it asks for, wait until the bot has dismissed its request, and comment again;
- GitHub does not list every commit, as with more than 250, so the trailers cannot be checked; or
- the bot's approval of the head already stands, unless it is one on [Codex's code review](#approving-on-codexs-code-review) alone, which can still go when Codex reports findings.

It answers nothing on the pull request then beyond its [👀 reaction](#acknowledging-commands), so look for the review, and for the reason in the log; the [`status`](#asking-for-the-status) command tells whether its approval stands and whether it requests changes. It reads the pull request again right before it submits the approval and after it, and dismisses the approval when the head moved or a reason to request changes came up meanwhile.

A comment leads to one approval at most. A redelivery neither repeats it nor brings it back once someone dismissed it, or a push did, but dismisses one that is outdated, in case the bot failed to at first; comment again to approve the pull request anew.

Once the bot has submitted an approval that still stands after that last check, it minimizes its own dismissed approvals submitted before it as outdated, on whatever grounds they were and whoever dismissed them, so the timeline shows only the approval that counts. They stay dismissed and readable when expanded. It leaves its approvals that still stand, its requests for changes, and other people's reviews as they are. A failure to minimize is logged and leaves the new approval standing; the next approval tries again.

On a Renovate pull request, such an approval is separate from the bot's [own](#renovate-approval): it makes no precedent for the same update elsewhere, and the bot still approves the update itself when a precedent allows it. Only that approval lets the bot [auto-merge](#renovate-auto-merge) the pull request.

### Approving on Codex's code review

The bot approves an open pull request that is not a draft, whoever but the bot itself opened it, once [Codex](https://chatgpt.com/codex) completed its code review of the head without findings. Codex submits no approval of its own. The bot only reads Codex's result, by fixed rules, and neither reviews the changes nor asks Codex for a review. The approval names the reviewed commit and links Codex's summary, and says that no maintainer asked for it.

It reads the comment that Codex keeps on a pull request and edits as its reviews proceed. OpenAI documents no format for it; the bot accepts exactly the one observed, in which these are the first two lines of the comment:

```text
<!-- codex-pull-request-review-summary -->
<!-- codex-review-state:v1 {"code_review":{"commit_sha":"478e60e1a647c055b27430fbc310c707c865badb","has_any_findings":false,"has_unresolved_findings":false,"status":"completed"},"security_review":{"commit_sha":null,"has_any_findings":null,"has_unresolved_findings":null,"status":null}} -->
```

The bot approves only when `code_review` has the `status` `completed`, the full SHA of the current head, and `false` for both kinds of findings. It ignores `security_review`, whatever it says, as well as Codex's reactions, its other comments, and its reviews. It approves nothing, and logs why, when:

- the comment is not by the Codex App, by its login and its account's ID, or someone else edited it last, which everyone who can write to the repository can do;
- the state has another version, lacks a field, or has one the bot does not know, so a change of the format by OpenAI stops these approvals until the bot supports it;
- the pull request has several such comments. Codex keeps one, so another may be a reply that someone led Codex to write;
- the bot's own request for changes is outstanding, or it would refuse a [command](#approving-on-a-maintainers-command) for a [reason to request changes](#requests-for-changes) or the number of commits;
- the bot's approval of the head already stands, on whatever grounds; or
- someone but the bot dismissed an approval of the head by the bot, on whatever grounds that was, or a push did. Only a command approves that head again.

It evaluates a pull request when Codex posts or edits the comment, and, because a clean result may have waited for them, when the pull request is opened, reopened, marked ready for review, or pushed to, and when its title or description is edited, after the bot's own [request for changes](#requests-for-changes) is settled. It reads everything from GitHub each time, so the order of the events does not matter, and again right before and after it submits the approval. Nothing polls Codex: when a delivery was missed, redeliver it, or give the command.

Each evaluation of an open pull request also dismisses the approvals of this kind that no longer hold, because Codex reports findings on the head by now, the head moved, or a reason to request changes came up. When Codex's next review of the same head is clean, the bot approves it again. A new review that is still running, or a summary the bot can no longer read, leaves an approval as it is. Approvals on a command and of equivalent Renovate updates are never dismissed on these grounds: a maintainer who gives the command on a head that Codex's review got approved gets an approval of its own. The dismissal needs the same access as that of a [request for changes](#requests-for-changes).

Once an approval it submitted stands, the bot minimizes its earlier dismissed approvals as outdated, as it does after a command. That does not change which head it approves again: one whose approval someone else dismissed still waits for a command.

As with a command, the required checks, the other reviews, and the merge stay GitHub's to decide, and so do the review threads, except those below. On a Renovate pull request, such an approval makes no precedent and does not let the bot [auto-merge](#renovate-auto-merge), and the bot still approves the update itself when a precedent allows it.

#### Resolving Codex's answered threads

Codex starts a review thread for each finding, and one that was answered but left open still blocks the merge where a ruleset requires all threads to be resolved. After the bot submitted an approval on Codex's code review, and checked that it still stands, it therefore resolves each open thread of the pull request that Codex started, by the login and the account's ID as above, when:

- the pull request's author, or a person who can write to the repository, replied in it; and
- its last comment is not Codex's, so an answer from Codex that nobody reacted to stays open.

The bot does not judge whether the reply settles the finding; it relies on Codex's clean review of the head. All other threads stay open and keep blocking the merge: those without such a reply, and those that people or other bots started. An approval on a command or of an equivalent Renovate update resolves none.

When GitHub refuses to resolve a thread, the approval stands, and the bot stops there and logs a warning with the reason. It tries again the next time it submits such an approval, usually for a new head; until then, resolve the threads by hand.
