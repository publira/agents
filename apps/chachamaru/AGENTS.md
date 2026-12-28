# Chachamaru Agent Guide

Conventions for Chachamaru, the maintenance bot, on top of the repository's [AGENTS.md](../../AGENTS.md). Paths are relative to `apps/chachamaru/`, and [README.md](README.md) describes the bot for its operators.

## Overview

Chachamaru is an eve app deployed to Vercel. It hosts GitHub-facing maintenance jobs and uses eve where agentic behavior helps, while deterministic jobs run without invoking a model. `agent/` is the eve agent (model, instructions, channels, hooks, tools, sandbox); `src/jobs/` holds the deterministic jobs.

Where a module goes depends on what it needs:

- `packages/*` of the workspace: what needs neither the app nor eve, which is access to GitHub and the registries, and the policies, which are pure functions.
- `src/`: what the bot does, as functions that get their clients, sandbox, and session record as arguments. It never imports from `agent/`, so its tests need no running eve session.
- `agent/`: the files eve finds by their place, which connect `src/` to eve and hold no decision of a job.
- `agent/lib/`: what several of those files share about an eve session, such as its state, what it is for, and how it starts, and the workflow of a webhook delivery. eve does not discover anything there. Each job that runs in sessions has a directory of its own, such as `agent/lib/lint-fix/`, and only what several jobs share sits in `agent/lib/` itself.

The rest of `src/` is grouped by what a module works with, and nothing sits in `src/` itself:

- `src/webhooks/`: the handlers of GitHub's webhook events;
- `src/endpoints/`: the handlers of the requests that the bot's public routes answer;
- `src/ai/`: the models and the steps that call them;
- `src/sandbox/`: running commands in a session's sandbox, and reading what came out of them;
- `src/runtime/`: what the deployment provides, its GitHub App, its switches, and its log.

Each directory has a subpath import in `package.json`, such as `#jobs/*` for `./src/jobs/*`, so a module outside it imports `#jobs/evaluate-renovate-update.ts`. A new directory gets one too. `#agent/*` covers all of `agent/`.

## Deterministic jobs and the agent

A job is a plain async function in `src/jobs/`. It takes its clients (an Octokit, registry options, the current time, the model step it may ask) as arguments, so tests pass fakes and nothing in it starts an eve session or calls a model of its own accord. Three things can call it:

- an eve tool in `agent/tools/`, when the model should decide when to run it;
- an eve schedule handler (`defineSchedule` with `run`), which can call the job directly instead of sending a prompt to the agent;
- an eve hook in `agent/hooks/`, for a job that needs a sandbox, as under [Sessions](#sessions).

Keep the decision logic in the job and the packages, not in the tool or the prompt.

## Settings and logs

`src/runtime/settings.ts` reads the deployment's switches. Every job that writes takes a `dryRun` option and honors `DRY_RUN` by evaluating without writing. Only a dangerous operation, such as having GitHub merge a pull request (`RENOVATE_AUTO_MERGE`), gets a switch of its own, with the README's settings table updated; a job whose writes a maintainer still acts on, such as a review or a pull request, does not. An invalid value reads as the safe side, so keep the default of a new switch on that side.

Jobs log one JSON line per decision through `src/runtime/log.ts`. Name the `job` and bind the fields that identify the work with `withFields`, such as the installation and the webhook delivery, and log why a job skipped, what it wrote, and whether a model was asked (`modelInvoked`), so that a decision can be audited from the logs alone. The README lists the fields.

## Commands

Run this from the repository root, once the packages are built:

- `pnpm --filter @publira/chachamaru dev`: start the bot locally with `eve dev`, which opens eve's terminal UI. It needs a model connection, which eve asks for on first start; `--no-ui` starts the server alone.

## eve

eve is in preview and changes quickly. Read the docs bundled with the installed version in `node_modules/eve/docs/` (start with `README.md`) before authoring tools, channels, schedules, or deployment settings, rather than relying on memory. `pnpm exec eve info` in this directory shows what eve discovered.

Every model the bot uses is an AI Gateway model ID in `src/ai/models.ts`, the agent's included, which `agent/agent.ts` imports; name a model there, not where it is called. A new model constant refers to `BASE_MODEL`, the only place that names a version, unless its job needs another model, and has its reasoning effort beside it, which the call passes as `reasoning`. A call that asks for structured output reads it through `finishedOutput` (`src/ai/finished-output.ts`), which rejects a response the model did not finish. On Vercel the deployment reaches the gateway through the project's OIDC token; locally, `eve dev` asks for a connection. A job that needs one answer of a model calls it with the AI SDK outside an agent session, as `src/ai/exclusion-editor.ts` does. A model that has to work on a repository's files does so as the agent, in an eve session, as described under [Sessions](#sessions); do not write a loop of tool calls.

The `eve` channel accepts Vercel OIDC and, under `eve dev`, localhost. Add an authenticator before exposing a route to anyone else. There are three exceptions. One is `GET /schemas/:name/:file` (`agent/channels/schemas.ts`), which serves the JSON Schemas of the files under `.chachamaru/`, such as `REGENERATION_CONFIG_JSON_SCHEMA` and `REVIEW_SIZE_CONFIG_JSON_SCHEMA` from `@publira/maintenance-policies`, each at its `$id`: it returns a public document generated from the parser's Zod definition and reaches neither the agent nor GitHub. Another is `POST /review-size` (`agent/channels/review-size.ts`), described under [Review size](#review-size). The last is `GET /` and `HEAD /` (`agent/channels/home.ts`), described under [Home page](#home-page).

`agent/agent.ts` sets `defaultTools: false`, which leaves the agent only the tools under `agent/tools/`. Each is dynamic and offered only in the sessions it is for: the file tools and `bash` in the lint fix's, `check-release-age-exclusions` in the others, such as a maintainer's in the terminal UI. The instructions under `agent/instructions/` differ the same way. A new tool or instruction decides this with `lintFixTargetOf` (`agent/lib/session-target.ts`) too.

### Sessions

A job that runs a repository's or a third party's commands, the regeneration, the lint fix, or the skills update, does so in an eve session of its own, never in the function of a webhook delivery or a schedule, and never in a Vercel Sandbox it creates itself. Such a job has two parts, which stay plain functions:

- A plan (`planRegeneration`, `planLintFix`, `planSkillsUpdate`) reads GitHub and decides whether there is anything to do. The webhook handlers and the schedules call it, start the session with what it returns, and do not wait for it.
- The rest takes the session's sandbox (`SessionSandbox`) as an argument, so tests run its commands on a local repository instead, reads back what changed through `src/sandbox/git.ts`, and writes to GitHub from the app runtime. The sandbox gets no credential of the App beyond a token that can only read the one repository, only for a private repository, and only for the fetch. Finish every fetch before a command of the repository starts, since a process can read the arguments of the others in its sandbox.

A session is started through `startSession` (`agent/lib/start-session.ts`), from a schedule with `startSessionFromSchedule`, at an address that names the job and the head or the repository, so one runs at a time for each. The sessions belong to the `github-webhooks` channel, whose state says which job a session is for and on what (`SessionWork`). eve registers a channel by its routes, so one without a route cannot start a session.

A hook runs the job. `agent/hooks/model-free-jobs.ts` runs the regeneration and the skills update on `turn.started`, before the first model call, and ends the session, so none is made. Add a job that needs no model there. The work of one hook event runs in one Vercel Function, so its commands' timeouts together have to stay well within 800 seconds; `MAX_REGENERATION_SECONDS` keeps a regeneration's to that. eve does not run a hook again that a stopped function cut off, so each hook ends a session that reaches the model without what `turn.started` does, and `startSession` ends one that settled its turn but never ended before it starts the same work again.

Approval and auto-merge must not run on a head whose output may be out of date. The evaluation that starts a regeneration therefore stops, its session evaluates the rest (`regenerateAndEvaluate`), and any other evaluation asks whether the head's session runs (`isRegenerating`). Each decides only on the head whose regeneration it looked at, since one pushed meanwhile may have a regeneration of its own: approval and auto-merge get that `headSha` and leave any other head alone.

`agent/sandbox.ts` defines the sandbox, which eve opens only once a hook or a tool asks for it and deletes with the session.

### Lint fix sessions

The lint fix is the one job whose session calls a model. After its plan, the job (`src/jobs/apply-lint-fixes.ts`) has a part on each side of it:

- `prepareLintFix` runs the automatic fix in the session's sandbox and commits it, or, when it leaves findings, returns the attempt for the model.
- `finishLintFix` checks what the model changed and decides what to commit.

`agent/hooks/lint-fix.ts` calls them around the model, on `turn.started` and `turn.settled`, and ends the session, so a fix that needs no model makes no model call. It also stops the model when its time or its steps are up.

The preparation fetches with the read token, which it does not store, and `denyNetwork` cuts the sandbox off before the model starts; the model's calls run in the app runtime. The model can change anything in the sandbox, so what the job reads from it afterwards is untrusted: the job runs the check itself, and compares the automatic fix's files with the object IDs it kept from before the model, because approval accepts that commit. Give the model only what the bot produces, such as a command's output or a diff, never text someone wrote on GitHub, and keep the decision what to commit in the job and the policies.

`src/ai/lint-findings.ts` holds what the model is told and reads what it did from the session's record.

### Home page

`agent/channels/home.ts` replaces eve's default home page with the bot's own (`src/endpoints/home.ts`), for people who wonder what the bot is. Keep it one static document, the same for everyone: no request to GitHub, no agent session, and nothing about the deployment, its settings, or the repositories the App is installed on. It works without JavaScript and loads nothing, not even from its own host, which its `Content-Security-Policy` holds the browser to.

The page introduces the jobs in groups and leaves the details to the README, whose sections it links by their headings. When you add a job or rename a heading, check the page too; its test fails for a link to a heading that the README does not have.

## Deployment

The Vercel project's Root Directory is `apps/chachamaru`.

A Vercel build has eve prepare its sandbox templates, which needs the project's OIDC token even though the bot's has no `prepare` step, so `eve build` with `VERCEL=1` fails outside Vercel unless the directory is linked (`eve link`) and its environment pulled.

## GitHub authentication

The bot authenticates as the Publira GitHub App. `@publira/github` signs the App's JWT and requests installation tokens (`createGitHubApp`); `src/runtime/github-app.ts` reads its credentials from `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, and `GITHUB_WEBHOOK_SECRET`. Without them the bot still starts, its tools read public repositories anonymously, and the webhook route answers 503. The README lists the App's permissions and how to configure each environment.

Do not give the deployed bot a personal access token or a `GITHUB_TOKEN` variable: it would act as a person, with that person's access, instead of as the App. Do not log a token, a key, the webhook secret, or a whole payload; pass the log the fields it needs one by one.

Request a new App permission only for a concrete API call that needs it, and say which in the pull request. Jobs cannot change `.github/workflows/`, which would need the Workflows permission.

### Renovate update approval

The approval job (`src/jobs/approve-equivalent-renovate-update.ts`) identifies an update by the comments the organization's Renovate preset writes at the top of each pull request body through `prHeader`, one `<!-- publira-renovate-update ... -->` per update, and never by the visible table or the title. None of Renovate's default output carries every field the job needs: the title has no from-version, the table varies its columns between pull requests and never names the manager, which the review reports, and the `renovate-debug` comment holds no update data. A repository whose Renovate configuration sets its own `prHeader` gets no such comments, and its pull requests are not approved. Change the comment's fields in the preset and in `@publira/maintenance-policies` together; the parser refuses a field it does not know.

The bot's own commits that sync the Dev Container lock files (`src/jobs/sync-devcontainer-lock-file.ts`), regenerate generated output (`src/jobs/regenerate-generated-output.ts`), and apply the automatic lint fixes (`src/jobs/apply-lint-fixes.ts`) do not make a pull request foreign: `evaluateRenovateCommits` accepts a verified commit by the bot that changes only the lock files beside the `devcontainer.json` files the pull request changes, or only the generated paths of the targets that `.chachamaru/regenerate.yml` declares on the base branch and whose triggers Renovate's commits change (`triggeredRegenerationTargets`), read from those commits rather than the pull request's diff, which loses a trigger the bot restored, or that carries the lint fix's subject and changes no lock file, `package.json`, or file under `.github/` (`isLintFixRefusedPath`). Keep the job's refusal and the policy's on that one function. Any other commit by the bot still counts as foreign, and so does, whatever it changes, its commit of a model's fixes of the lint findings (`LINT_FINDINGS_FIX_COMMIT_SUBJECT`): a maintainer reviews code a model wrote. Its commit of the `minimumReleaseAgeExclude` entries a maintainer approved (`src/jobs/exempt-release-age-violations.ts`) is another such commit: it changes which versions pnpm installs, and the maintainer who asked for it reviews the pull request.

A precedent has to match every field except the manager. The datasource, the package name, the versions, and the digests identify the release that a maintainer vouched for. The manager only names the kind of file Renovate rewrote, and the same manager already rewrites different files in each repository. The commits and CI of the pull request itself guard what differs. Keep the manager out of the fingerprint unless a concrete case shows two different releases that only the manager tells apart.

An approval is bound to its commit, and the API changes neither a review's commit nor its state, so every new head gets a new `APPROVE` review. Only the run that submitted it (`created: true`), with the head unchanged afterwards, then minimizes the bot's own reviews submitted before that approval through `minimizeOutdatedReviews` from `@publira/github`, with the `OUTDATED` classifier. It compares review IDs rather than commits, so a concurrent run's approval of a newer head stays expanded. Do not rewrite an earlier review's body instead: it records what the bot checked when it approved that commit. A failed minimization is logged and not retried; the approval stands.

### Renovate update auto-merge

The auto-merge job (`src/jobs/auto-merge-renovate-update.ts`) runs after the approval job on every evaluated Renovate pull request, but it is a separate decision: `canAutoMerge` in `@publira/maintenance-policies`. `RENOVATE_AUTO_MERGE` turns it on and off without affecting approval. A decision applies to one head only. It requires the bot's own approval of the head as an equivalent update, not one on a maintainer's command or on Codex's code review, and evaluates the approval policy again on that head. It passes the head to GitHub (`expectedHeadOid`, or `sha` for a direct merge), so GitHub refuses the merge for any other head. Every evaluation makes the decision again, because GitHub does not enforce the approval policy. When the head moves, the approval is dismissed, or the decision no longer holds, the bot takes back its auto-merge or queue entry; it detects this by comparing when auto-merge was enabled with when the head was approved. The required checks and rulesets stay GitHub's to enforce. Keep the decision deterministic: no model takes part in it.

### Commands in comments

A command is a comment that is nothing but a mention of the bot and the command, and possibly a footer below it (`isBotCommand` in `@publira/maintenance-policies`), by a person who can write to the repository (`src/jobs/receive-command.ts`). A footer starts with a blank line and a thematic break, and is not recognized by its text. Give a new command a name in `BotCommand`, a job that starts with `receiveCommand`, and a handler through `createPullRequestCommandHandler`. A redelivered comment must not act on what came after it.

`receiveCommand` checks who gave the command and then calls `acknowledge`, which the handler makes with `createCommandAcknowledgement` (`src/webhooks/command-acknowledgement.ts`): the bot's `eyes` reaction to the comment, before the job reads or writes anything for the command. It says that the bot received the command, so never make it depend on the outcome, and never let a failure of it stop the job. The reply that approves a release age exemption is recognized by its own looser rules, and its job calls `acknowledge` itself, once it found the question the reply answers.

`evaluateTrailerTrim` decides both whether the request for changes names the command `trim-after-trailers` and what the command (`src/jobs/trim-after-trailers.ts`) cuts off. Keep every condition on the description and the commits there, so that the review offers the command only when it works. Never recognize a tool's footer by its text. The job tells that a comment was handled from the time of the description's last edit, and leaves the reviews to the event of its own edit.

The `status` command (`src/jobs/answer-status-command.ts`) tells on the pull request what the jobs that decide without a sandbox or a model make of it. It calls the jobs themselves in a dry run, so that the answer cannot differ from what they do; do not decide anything a second time there. A new job of that kind that acts on pull requests joins it. Everyone who can read the pull request reads the answer (`src/jobs/status-answer.ts`), unlike the log: show a reason as code, quote nothing written on the pull request, and name no private repository. A condition of the approval whose `detail` does either has a `publicDetail` for that.

### Requests for changes

`src/jobs/request-changes.ts` keeps the bot's one request for changes, and `src/jobs/change-request-grounds.ts` says on which grounds it makes it and what it says on each. GitHub counts only the last review of one reviewer, so never submit a second request with a marker of its own: dismissing one could lift the other. A new ground for requesting changes gets a verdict in `judgeChangeRequestGrounds` and a section in the body, with a separator that no text above it can hold, since `readChangeRequest` reads the sections back. The approvals then refuse for it too (`findChangeRequestObjection`). Every run judges all grounds and writes the whole body, so that concurrent runs settle on the same one; do not have a job edit its own section alone. A ground that cannot be judged keeps what the request already says.

Every request starts with `CHANGE_REQUEST_MARKER`, which has to keep its value: it recognizes the requests submitted so far.

The files under `.chachamaru/` are one ground. A new one joins `CONFIG_FILES` in `config-files.ts` of `@publira/maintenance-policies` together with its parser, in the same change that has a job read it. The review has to use the parser the job uses. Until then the bot names the file as unknown (`src/jobs/comment-on-unknown-config-files.ts`).

The message of the squash commit is another. The grounds are judged without a request to GitHub, so what one needs to know is read by `readReviewedPullRequest`, for which `src/jobs/read-squash-commit.ts` asks commitlint and, only for a message it rejects, the repository. `src/jobs/lint-commit-message.ts` puts the commitlint preset together from its parts, since `@commitlint/load` looks for packages and files that a bundled function does not have. Its test compares the result with what the loader makes of the preset; when an update of the preset fails it, follow the preset there. The preset resolves its own formatter as it is imported, so it stays out of the bundle (`externalDependencies` in `agent/agent.ts`), and the module imports the formatter so that the build copies it along. After a change to either, start the output of `eve build` from a copy outside the repository, where no `node_modules` makes up for a missing file. Do not load a repository's own commitlint configuration: it is code.

### Approval on a command

The job that approves on a maintainer's command (`src/jobs/approve-on-command.ts`) says nothing about the changes, so nothing else may count its review as the bot's judgment. A review of the bot that has a purpose of its own starts with a marker, an HTML comment; the approval of an equivalent update is the one without. `ensureReview` never counts, adopts, or submits a review of another purpose, and `isMarkedReview` tells them apart elsewhere. Start the reviews of a new job with a marker too.

An `issue_comment` event names no head, and it can be redelivered after a push. The job therefore compares the comment's time with that of the branch's last update, from the repository's activity, and not with a commit's date, which its author sets.

GitHub counts only the last approval or request for changes from one reviewer. The job checks for the bot's request for changes in `confirm`, which `ensureReview` calls while the run holds the bot's only pending review, so that `src/jobs/request-changes.ts` cannot submit one between the check and the approval.

### Approval on Codex's code review

The job that approves on Codex's code review (`src/jobs/approve-on-codex-review.ts`) and the one for commands share `src/jobs/own-approval.ts`: how they read the pull request, why they refuse, how they submit, and how they minimize the bot's dismissed approvals afterwards. Keep a safeguard that applies to both there.

`evaluateCodexReview` in `@publira/maintenance-policies` reads Codex's summary, whose format is observed and not documented. Anything it does not know in full is unverified, which neither approves nor takes an approval back. When OpenAI changes the format, support the new version there from real comments rather than loosening the schema. GitHub keeps Codex as the author of a comment that someone else edits, so the reader of the comments (`listIssueCommentsWithEditors`) has to go on returning the last editor.

Its approval may be dismissed for reasons that do not concern the bot's others, so no other approval may be left out because this one stands, and the job dismisses only the reviews that start with its own marker. It tells its own dismissals, after which the head can be approved again, from everyone else's, which last, by the pull request's events.

A dismissed review does not tell whether it approved, so `isDismissedApproval` and `minimizeDismissedApprovals` from `@publira/github` take every dismissed review of the bot for an approval that does not start with the marker of its requests for changes, `CHANGE_REQUEST_MARKER`. A job that starts to submit another kind of review has to be told apart there too. Do not minimize with `minimizeOutdatedReviews` here: it also hides the approvals that still stand on other grounds.

Only the run that submitted the approval, once it stands after the final check, resolves Codex's answered threads (`src/jobs/resolve-answered-codex-threads.ts`). `findAnsweredCodexThreads` in `@publira/maintenance-policies` decides which, without judging a reply. A failure there must never fail the job, whose approval stands without it.

The job runs on Codex's comment, and at the end of the handler that keeps the bot's request for changes, not in a handler of its own for the same event: handlers of one event run at the same time, and the bot's request for changes has to be dismissed first.

### Issue metadata

The job that completes issue metadata (`src/jobs/complete-issue-metadata.ts`) decides with `@publira/maintenance-policies` (`issue-metadata.ts`) what is missing, what the model is asked, and which of its answers are written. The model only proposes. Keep the names of types, fields, options, and milestones out of the code: they come from GitHub.

A job that adds, removes, or acts on a label adds its name to `JOB_LABELS` there, so that the model is never offered it.

Nothing records that metadata was left empty on purpose. Metadata that may stay empty must therefore never be what makes the reconciliation evaluate an issue in every run; `listRequiredIssueMetadataGaps` names only what an evaluation fills in. `RECONCILIATION_INTERVAL_MS` has to match the cron of `agent/schedules/complete-issue-metadata.ts`.

GitHub clears an issue's field values when it is sent an empty list of them, even by the request that adds values, and the `PUT` request replaces all of them. Write them only through `addIssueFieldValues`.

### Stale claims

The job that releases the issues nobody works on (`src/jobs/release-stale-claims.ts`) decides with `evaluateStaleClaim` in `@publira/maintenance-policies`. GitHub's timeline has no entry for a change of an issue's status, which only the issue's last update shows, and that update does not say who made it. Whatever the timeline does not explain therefore counts as activity, and only the bot's own comments on the claim, recognized by their markers, do not. An update by someone else in the seconds after such a comment is hidden by it, so read what the timeline leaves out, such as an edit of the description, by itself. A new comment of this job needs a marker that `isClaimComment` knows, or it answers the bot's own question. A mention adds entries on behalf of whoever is mentioned (`PASSIVE_EVENTS`), which are no activity either.

Read the issue after its timeline and its pull requests, so that its last update shows what those reads missed. The bot releases an issue only on a day a comment named. The time of an issue's last update orders the issues of a run and must not leave one out: the comment on a release that then failed updates the issue too, and the next run has to find it.

### Review size

The job that labels a pull request's review size (`src/jobs/label-review-size.ts`) and the endpoint that scores a diff before there is one (`src/endpoints/review-size.ts`) have to agree on the same changes, so keep whatever decides a score in `review-size.ts` of `@publira/maintenance-policies`. What a repository's files weigh is the repository's own to declare, in `.chachamaru/review-size.yml`: do not add a path or a coefficient of one repository to the bot. Both read the file from the default branch through `readReviewSizeConfig` (`src/jobs/review-size-config.ts`), and score nothing without a valid one, never with a fallback. The labels' thresholds stay in the bot, so that a label means the same in every repository.

`parseReviewSizeConfig` is the authority on the file, for the [review of a pull request that changes it](#requests-for-changes) too, and its JSON Schema is generated from the same Zod definition. A change that makes a valid declaration invalid needs a new major version of the schema.

Diffs of private repositories and of security advisories reach the endpoint. Log nothing of the request's body, not even a path in it or an error message that quotes it, and keep the test that asserts so. The endpoint takes no credentials: do not have it answer anything about a repository beyond the score of the diff it was sent, or accept a caller's GitHub token.

The endpoint's caller can name any repository. Answer the same `404` for one that does not exist, one without the App, and one without the file, so that the endpoint does not tell which private repositories exist, and log a name only once the file has been read there. Read GitHub through `createRepositoryCache` (`src/endpoints/repository-cache.ts`), which keeps refusals too and bounds how many repositories it remembers.

### Webhooks

GitHub delivers the App's events to `POST /github/webhooks` (`agent/channels/github-webhooks.ts`). The route verifies the signature, starts a workflow (`agent/lib/webhook-delivery.ts`) that runs the event's handlers from `createWebhookStepHandlers` (`src/webhooks/handlers.ts`), each as a step of its own, and answers once the workflow is started. Subscribe the App to an event only once it has a handler.

eve makes another attempt at a step that failed, or that its function's end cut off, and leaves the other steps alone. A handler therefore logs a failure of its job and then throws it: one that only logs it is never tried again. `runWebhookStep` (`src/webhooks/run-webhook-step.ts`) decides whether another attempt follows and after how long, since eve's own wait is a second; keep that decision there, and the workflow module to what needs eve. An attempt runs the whole handler again, which checks what is in place, so the clients still never retry a write.

A step's arguments are stored with the workflow run, for private repositories too. Make a handler with `defineWebhookHandler` from the schema of what it reads of the payload: the route starts the workflow with that and nothing else, and the step parses it again, so the schema has to accept what it returns. Keep a schema to what the handler uses, and never add a title, a description, or a body that it does not need.

A step has nothing of the request, so it creates the App's client itself and cannot reach the channel. A handler that starts a session belongs in `createSessionWebhookHandlers` instead, which the route runs in the function of the request, after the answer, and which nothing tries again: give its job a sweep, as the Renovate updates have.

eve accepts `"use workflow"` and `"use step"` only in a function declaration, in a module the route imports, and never in the channel's file. `eve dev` cannot start a workflow function, so the route runs every handler in the background there; test a change to the workflow with `eve build` and `eve start`.

GitHub makes no second attempt at a delivery that failed, so an hourly job (`src/jobs/redeliver-failed-webhooks.ts`) asks for one, as the App itself rather than as an installation. `decideWebhookRedeliveries` in `@publira/maintenance-policies` decides which from GitHub's list of the attempts, the only record there is, and leaves a delivery alone whose first attempt is not in the part it read: the count of its attempts would never reach the limit. `REDELIVERY_WINDOW_MS`, `MAX_WEBHOOK_DELIVERY_ATTEMPTS`, and the cron of `agent/schedules/redeliver-failed-webhooks.ts` have to fit each other, so that every attempt fits in the window with a run to spare. GitHub records a delivery as successful once the route answers, so the job sees no handler that fails afterwards; that is the workflow's to try again.

GitHub can deliver an event twice, a failed delivery is redelivered, a step is tried again, and the bot has no database to remember deliveries in. A handler, like a scheduled job, therefore checks what is already in place before it writes: write through `commitToBranch`, `ensurePullRequest`, and `ensureReview` from `@publira/github`, which leave a change that is already there as it is.

### Inactive branch cleanup

The daily cleanup calls `cleanupInactiveBranchesEverywhere` without a model or a sandbox. The file on the default branch is the repository opt-in, and the existing `DRY_RUN` stops writes across the deployment. Keep the opt-in parser and time-based eligibility in `@publira/maintenance-policies`, and GitHub reads and the guarded mutation in `@publira/github`. The repository declares all issue sources because GitHub exposes development links on issues only. Read every page needed to establish that there is no link, including on closed issues. Failed or incomplete reads keep the branch.

Activity comes from the repository's activity feed, with the evaluated branch's latest entry checked again before a write. The commit date, author, and branch creator are immaterial. Keep the activity ID as well as the SHA so that recreations at the same commit are detectable once the activity feed records them.

Use GitHub's `updateRefs` with `beforeOid` for deletion and atomic creation of the backup ref when required. Keep backups outside `refs/heads/` and `refs/tags/`. Never substitute an unguarded delete, force an update, or put the App on a ruleset bypass list for this job. The [operator guide](README.md#inactive-branch-cleanup) describes the remaining races, retention, and restoration.
