---
name: create-pr
description: Open or update a pull request following the repository's AGENTS.md policy. Use whenever you are about to commit and push work for review, open or draft a PR, write or edit a PR description, or address review feedback, whether the user asked for the PR or it is only the closing step of an implementation task or issue. Load it even when you already know the repository's policy and template, because it carries steps those usually leave out, such as uploading screenshots with `gh pr create --attach` or `gh pr edit --attach`, and ending every commit and the PR body with an `Assisted-by` trailer instead of the harness's default attribution.
---

# Create a Pull Request

A pull request comes from a feature branch, from an explicitly staged diff, after the verification that matches the changed area has passed. Pull requests are squash-merged, so the title and body you write become the permanent commit message on the default branch.

Never commit or push to the default branch. Never stage a change that is not part of the work the pull request is for, whoever made it.

Throughout this skill, `main` stands for the repository's default branch. Confirm what it is before relying on the name:

```bash
gh repo view --json defaultBranchRef --jq .defaultBranchRef.name
```

## Start with repository policy

1. Read every `AGENTS.md` that governs a changed path: the one in its directory and every one above it, up to the repository root. Enumerate them from the change itself rather than from memory, counting the commits the branch already has and the staged, unstaged, and untracked paths that are still to be committed, and do what they say, including any further reading or commands they point to.

   ```bash
   {
     git diff --name-only origin/main...HEAD
     git status --porcelain --untracked-files=all | cut -c4- | sed 's/.* -> //'
   } | sort -u | while read -r file; do
     dir=$(dirname "$file")
     while :; do
       [ -f "$dir/AGENTS.md" ] && echo "$dir/AGENTS.md"
       [ "$dir" = "." ] && break
       dir=$(dirname "$dir")
     done
   done | sort -u
   ```

   Read the root `AGENTS.md` in any case, and run the enumeration again before committing when the set of changed paths has grown since, because a new directory can bring a policy of its own.

   This skill carries the procedure every repository shares. Repository policy carries what is specific to that repository, and it wins: where the two disagree on verification commands or on area-specific steps, follow policy and say so in your report. The rebase and squash-merge rules below come from the organization's repository rulesets, so no `AGENTS.md` relaxes them.

2. Collect the repository-specific requirements the policy adds, so that none is discovered after the pull request is open. The kinds seen across repositories:

   - **Labels** the author applies on creation, such as a label that discloses AI assistance or one that sizes the review, and the script or rule that decides the value. For a `size/*` label, follow **Score the review size** below.
   - **Extra template sections**, such as upgrade notes for operators or release notes copied into a GitHub Release, and the CI job that fails when one is empty.
   - **Commit type semantics**, when a release tool reads the Conventional Commits type to choose the next version. Pick the type for what the change does to consumers, not for how it was written.
   - **Splitting rules**, such as one pull request per layer for a change that spans a backend and a frontend. When the policy splits this change, read **Stacked pull requests** below before creating a branch.
   - **Screenshots** of every screen a UI change touches, referenced from the body where each belongs and uploaded with the `--attach` flag of `gh pr create` and `gh pr edit`. The flag exists from GitHub CLI 2.99.0; check `gh --version` first, and with an older `gh` or a GitHub Enterprise Server host, upload the image by other means the policy or the user names and paste the resulting URL into the body instead.
   - **Verification order**, such as a build that must run before the tests because a generated or embedded artifact depends on it.

3. Run `gh auth status` and `gh repo view` to confirm the account and the target repository.
4. Inspect the actual state before changing anything:

   ```bash
   git branch --show-current
   git status --porcelain
   git diff
   git diff --staged
   git log --oneline origin/main..HEAD
   ```

Establish what belongs to this change before you write to the index, the branch, or the remote.

## Protect unrelated work

The working tree may hold edits that are not part of this change. The test is the scope of the pull request, not who typed the edit: a correction or an addition the user made by hand to the same work belongs in the pull request, and an edit for something else does not, even if you made it.

- Stage by explicit path only: `git add <path> <path>`.
- Never run `git add .`, `git add -A`, `git add -u`, or `git commit -a`.
- Never run `git stash`, `git checkout --`, `git restore`, `git reset --hard`, or `git clean` to tidy a file you did not intend to change. Leave unrelated modifications unstaged and untouched.
- Add untracked files one by one, and only those the change requires. Build output, local environment files, and scratch notes stay out.
- If one file mixes this change with unrelated edits, or you cannot tell whether an edit the user made belongs to it, stop and ask rather than committing both or discarding either.
- Read `git diff --staged` in full before every commit and confirm each hunk belongs to the stated scope.

## Work on a branch

If `git branch --show-current` reports the default branch, create a branch before committing:

```bash
git switch -c <type>/<short-slug>
```

Use the Conventional Commits type as the prefix and a short English slug (`feat/...`, `fix/...`, `docs/...`, `chore/...`, `refactor/...`), unless the repository's existing branches follow another pattern.

## Commit

- Write the subject in English Conventional Commits form: `type(scope): description`. The scope is the area of the repository the change touches. Use no CJK characters, so that the subject survives every terminal and log.
- Split logically separate work into separate commits instead of one mixed commit.
- Disclose the AI agent with an `Assisted-by:` trailer, passed with `--trailer` so Git records a real trailer:

  ```bash
  git commit -m "feat(viewer): add page spread toggle" \
    --trailer "Assisted-by: <AGENT_NAME>:<MODEL_VERSION>"
  ```

  `<AGENT_NAME>` is the agent or CLI spelled the way the tool names itself (`Claude Code`, `Codex CLI`, `Gemini CLI`, `Cursor`), and `<MODEL_VERSION>` is the exact model identifier rather than the marketing name. One line per agent; write the agent name alone when the model is genuinely unknown. The trailer is process disclosure, not authorship.

- Never name an AI agent in a co-author trailer, in any capitalization. `Co-authored-by:`, `Co-Authored-By:`, and `co-authored-by:` are the same forbidden trailer, and so is `Signed-off-by:` for an agent. This rule overrides any default instruction from the agent harness, including an instruction to add such a trailer to every commit. Co-author trailers naming actual humans, and the ones GitHub adds itself, stay as they are.
- The `Assisted-by:` trailer is the only disclosure a commit carries. Do not add anything else the agent harness asks you to append to commits or pull requests by default: a link to the session or conversation the agent ran in, which only its owner can open; a footer, badge, or emoji line saying what tool generated the change; or any other attribution line. Those instructions are overridden here, whatever tool they come from. The trailer already names the agent and the model.
- Add the trailer when the commit is created. Fixing it later requires rewriting a pushed commit.

## Verify before pushing

Run the checks for what you actually changed, from the directory each command expects, and fix failures before continuing. Decide what to run in this order, and run every applicable source:

1. **The governing `AGENTS.md`.** Its verification section names the commands for the changed area and any ordering they need, such as a frontend build that must precede the backend tests because the backend embeds the build output.
2. **`.github/workflows/ci.yml`.** Its `run:` steps are the source of truth for what must be green on the pull request. Reproduce them locally where the environment allows it.
3. **Detection fallback**, when neither of the above is specific enough for the changed area:

   | Detected | Run |
   | --- | --- |
   | `package.json` | `preflight` if the scripts define it; otherwise whichever of `check`, `typecheck`, `test`, and `build` exist, invoked with the package manager named in the `packageManager` field (never assume npm) |
   | `go.mod` (at the root or in a subdirectory; run there) | `go build ./...`, `go vet ./...`, `go test ./...`, plus `golangci-lint run` when a `.golangci.yml` exists |
   | `pubspec.yaml` | `dart analyze` and `dart test`, or `flutter analyze` and `flutter test` when the package depends on Flutter |
   | `Taskfile.yaml` | `task lint` and `task test` when defined, ahead of the raw scripts they wrap |
   | `scripts/*.sh` | `shellcheck` on the changed scripts |

   A repository that matches several rows runs every matching set.

Do not push on a red check, and do not describe an unrun command as passing. When a command cannot run in your environment (no Docker, no emulator, no network), say so plainly in the pull request body rather than implying it passed.

## Rebase before every push

The repository rulesets require a branch to carry the current default branch before it can merge. Rebase before the first push and again before every follow-up push:

```bash
git fetch origin main
git rebase origin/main
```

Where a merge queue builds the pull request on top of the default branch before merging, the rebase is still what finds a break that is not textual, a change that merges cleanly and fails next to what landed while the pull request was open, before the queue drops the pull request and rebuilds every entry behind it.

If the rebase moved your commits, re-run the verification commands for the changed area before pushing; a green run from before the rebase says nothing about the rebased tree. Once the branch has been pushed, push again with `--force-with-lease`, never a bare `--force`.

### When the rebase refuses to start

`git rebase` aborts on tracked changes it would have to carry, staged or not. Untracked files do not block it. `git stash`, `git reset --hard`, and `git restore` are not the way out; they put someone else's work at risk to unblock yours.

Stop and tell the user which paths block the rebase, quoting `git status --porcelain` and the rebase error, and let them commit or park their own edits. Offer the throwaway-checkout route below only if the user asks you to proceed without touching those edits. Bind every step to that checkout with `git -C`: a bare `git push origin HEAD:<branch>` run from the original worktree would resolve `HEAD` to the pre-rebase commit and push the stale state.

```bash
git worktree add --detach <tmp-path> <branch>   # clean tree at the branch tip
git -C <tmp-path> rebase origin/main
# run the verification commands in <tmp-path>
git -C <tmp-path> push origin HEAD:<branch> --force-with-lease
git worktree remove <tmp-path>
```

This route updates the remote only. Say so plainly: the rebased commits are on the remote branch, the local branch ref still points at the pre-rebase commit, and the user has to reconcile it once their own edits are committed. Do not report the local branch as rebased.

## Push

```bash
git branch --show-current   # confirm this is not the default branch
git push -u origin HEAD
```

## Score the review size

A repository can sort its review queue by one `size/*` label per pull request, from `size/xs` to `size/xl`, which Chachamaru, a maintenance bot, computes from the diff. Set it when you open the pull request, from the final diff: after the last commit, rebase, and push, and before you write the body, because raising the size has to be explained there. The weights, the formula, and the thresholds belong to Chachamaru; never reproduce them or estimate a size yourself.

### Check that the repository is scored

Score a pull request only when `.chachamaru/review-size.yml` exists on the default branch of the target repository, the one the pull request is opened against. Ask GitHub, which answers from the default branch, rather than the working tree:

```bash
repo=$(gh repo view --json nameWithOwner --jq .nameWithOwner)   # the target repository
gh api "repos/$repo/contents/.chachamaru/review-size.yml" --silent
```

A pull request that introduces the file is therefore not scored by its author. When the file is missing or cannot be read, send nothing, set no size, and continue.

Never send the diff of a fix for a vulnerability that is not public yet, such as one prepared in a draft security advisory.

### Score and choose the label

Post the three-dot diff against the actual base of the pull request, as binary data so that `curl` keeps its line breaks:

```bash
repo=$(gh repo view --json nameWithOwner --jq .nameWithOwner)
base=origin/main   # the branch the pull request is opened against
head=HEAD
diff=$(mktemp)
git diff --no-color --no-ext-diff "$base...$head" > "$diff" && [ -s "$diff" ] &&
  curl -sS --fail-with-body --max-time 30 --data-binary "@$diff" "https://chachamaru.publira.dev/review-size?repository=$repo" |
  jq '{score, label, error}'
rm "$diff"
```

Checking that the diff is not empty matters: a wrong base would otherwise score as the smallest size.

Use the returned `label`, with one adjustment. When concurrency, authentication, a migration, or a subtle invariant makes the change materially harder to review than its lines suggest, raise it by exactly one level, and say in the Summary that you did and why. `size/xl` is the maximum and stays as it is. Never lower the result.

| Returned | Change | Label to set |
| --- | --- | --- |
| `size/s` | a new settings form | `size/s` |
| `size/s` | a new lock order in the job queue | `size/m`, explained in the Summary |
| `size/xl` | a data migration | `size/xl` |
| an error, or no answer | any | none, reported |

Pass that one label to `gh pr create` next to the other labels the policy requires, and never a second `size/*` label:

```bash
gh pr create --title "..." --body-file <path> --label ai-assisted --label size/m
```

### When there is no size to set

A missing size never holds up the pull request. When the request fails, or the answer holds no `size/*` label, open the pull request without one, and report the omission and the error. Do not guess a size.

The same applies when you cannot apply the label, because the repository does not define it or you lack the permission. `gh pr create` can fail before or after it opened the pull request, so look for one with `gh pr view` first, and only when there is none run the command again without the `size/*` label, keeping the others.

Chachamaru fills in a missing size itself when a pull request is opened as ready or a draft is marked ready. It leaves a size the author set alone.

### Keep the size on later pushes

The label records the size at the time the pull request was opened. When you update a pull request that already has a `size/*` label, whoever set it, do not score it again, replace the label, or add another.

## Write the title and the description

Because merges are squash merges, GitHub uses the pull request title as the merge commit subject and the body as its message. Write both as the permanent commit message, not as throwaway review notes, and write both in English whatever language the conversation with the user is in.

- **Title**: short English Conventional Commits, matching the primary commit, without CJK characters. It must stand on its own in `git log`.
- **Body**: fill the pull request template exactly. Keep every heading, in order; remove the HTML comments once each section is filled; check only the checklist items that are true. An unchecked box is honest; a checked one you did not do is not.

Find the template the way GitHub does, and use the first that exists:

1. The repository's own template: `.github/pull_request_template.md`, `pull_request_template.md`, or `docs/pull_request_template.md`, or a file under `.github/PULL_REQUEST_TEMPLATE/` when the repository keeps several.
2. The organization default, kept in the organization's `.github` repository. Fetch it rather than reading it from a relative path, because a skill installed into a repository carries only its own directory:

   ```bash
   owner=$(gh repo view --json owner --jq .owner.login)
   gh api "repos/$owner/.github/contents/pull_request_template.md" --jq .content | base64 -d
   ```

3. When neither exists, structure the body as **Summary** (normal sentences on what and why), **Changes** (bullets), **How to Test** (the reproducible steps and commands you actually ran), and **Checklist**.

Fill a template's extra sections as its comments instruct: a section that CI checks, such as upgrade notes copied into release notes, fails the pull request when it is left empty for a change that needs it.

End the body with the same `Assisted-by:` trailer as the commits, as the very last line, separated from the preceding text by a blank line:

```
Assisted-by: <AGENT_NAME>:<MODEL_VERSION>
```

One line per agent, and never an AI in a co-author trailer, exactly as for commits. The same exclusions apply as for commits: no session or conversation link, no "generated with" footer or badge, no harness attribution line of any kind, anywhere in the body. Anything that would land below the trailer, such as an attachment `gh` appends when the body does not reference it, belongs above it instead.

Link issues by their real relationship:

- `Fixes #123` only when merging this pull request genuinely resolves that issue and it should close.
- `Related to #123` for context, partial work, or a tracking issue that stays open.

## Create the pull request

Write the body to a scratch file, create the pull request from it, and delete the file afterwards:

```bash
gh pr create --title "type(scope): succinct description" --body-file <path>
rm <path>
```

Pass `--draft` when the work is not ready for review, `--base` when the target is not the default branch, `--label` for each label the repository policy makes the author apply, including the one from **Score the review size**, and `--attach <file>` for each screenshot the body references, when the installed `gh` is 2.99.0 or later. Never pass a flag the installed `gh` rejects; fall back as described under **Screenshots** above.

## Follow up after review

For every follow-up push:

1. Stage by explicit path and read `git diff --staged` before committing.
2. Commit in English Conventional Commits form with the `Assisted-by:` trailer via `--trailer`. Do not amend or squash commits that reviewers have already read unless the user asks; add a new commit so the review thread stays anchored.
3. Run the verification commands for the area you changed.
4. `git fetch origin main` and `git rebase origin/main`, then re-run verification if the rebase moved anything.
5. Push with `--force-with-lease`.
6. Update the body with `gh pr edit --body-file` when the change alters what the pull request does or how to test it, keeping the `Assisted-by:` trailer as its last line, and apply any label the policy ties to the new commits. Leave an existing `size/*` label as it is.

Reply to review comments in the same form as the original comment: a top-level comment gets a top-level reply, a line comment gets a threaded reply on that line. Never delete a posted comment.

## Stacked pull requests

The governing `AGENTS.md` decides whether and where a change is split: which changes are split into layers, which paths belong to each layer, and which edits ride with the lower layer. This section decides only how to build and ship the stack. When the policy does not split the change, open one pull request; never introduce a stack on your own.

A stack is a chain of branches with one pull request each. The bottom layer is based on `main`, and every other layer on the branch below it. Everything above applies to each layer, except where the steps below replace a command. Where a separate skill for `gh stack` disagrees with this section, this section wins. The examples use two layers; a taller stack repeats the same steps.

### Build the layers

Install the `gh stack` extension, and let Git replay a conflict resolved in one layer in the layers above it:

```bash
gh extension install github/gh-stack
git config rerere.enabled true
```

Create the bottom layer, commit its work, then branch the next layer from it:

```bash
gh stack init <lower-branch>   # creates the branch, or adopts an existing one
# stage by path and commit the lower layer
gh stack add <upper-branch>
# stage by path and commit the upper layer
```

Always pass the branch names, because the bare commands open a prompt. Commit with `git add <path>` and `git commit --trailer` as described above, never with `gh stack add -Am`, which stages the whole tree.

### Verify, rebase, and push

- Treat each layer's diff as a pull request of its own. Check it out, run the verification for what it changes, and compute any label the policy sizes by diff from that layer alone: `git diff origin/main...<lower-branch>` for the bottom layer, `git diff <lower-branch>...<upper-branch>` for the one above. The lower layer must pass without the upper one.
- Score the review size of each layer separately, once the stack is pushed, with the command from **Score the review size**. Only `base` and `head` change, so the lines of the lower layer do not count again in the upper one:

  | Layer | `base`           | `head`           |
  | ----- | ---------------- | ---------------- |
  | Lower | `origin/main`    | `<lower-branch>` |
  | Upper | `<lower-branch>` | `<upper-branch>` |

  Scoring the upper layer against `origin/main` would count both layers. Raise each result, or leave it, for what that layer changes, and pass each pull request its own label.

- `gh stack rebase` replaces `git rebase origin/main`. It fetches, rebases the bottom layer onto `main`, and replays every layer above. After resolving a conflict, stage the files by path and run `gh stack rebase --continue`; `gh stack rebase --abort` restores every layer. Verify again each layer that moved.
- `gh stack rebase` refuses to start while the working tree has any uncommitted change, untracked files included. Stop and tell the user, as in **When the rebase refuses to start**; the throwaway checkout described there handles a single branch, not a stack.
- `gh stack push` replaces `git push`, with or without `--force-with-lease`. It pushes every layer together and checks the lease of each.

### Open and link the pull requests

After `gh stack push`, open the layers from the bottom up, each with its own title, a body filled from the template, and the labels and issue links that are true for that layer:

```bash
gh pr create --head <lower-branch> --base main --title "..." --body-file <path>
gh pr create --head <upper-branch> --base <lower-branch> --title "..." --body-file <path>
gh stack link <lower-pr> <upper-pr>   # pull request numbers, bottom to top
```

- Do not open them with `gh stack submit --auto`, whose titles and bodies come from commits and branch names rather than from the template.
- `gh stack link` is mandatory. A base branch alone does not make a pull request part of a stack, and CI that runs only for pull requests into `main` does not start on the upper layer until it is linked. The link is in place when the command reports that it created the stack, or, on a second run, that the stack is already up to date.
- An upper layer opened before the link has not registered its `Fixes #123`, because GitHub reads closing keywords only on a pull request bound for the default branch. After linking, save the body of each upper layer once more with `gh pr edit <pr> --body-file <path>`, and confirm that `gh pr view <pr> --json closingIssuesReferences` names the issue. Delete the body files only then.
- `gh stack view --json` then shows the pull request of each layer and whether a layer needs a rebase. It lists open pull requests whether or not they are linked, so it does not replace the check above.

### Fix a layer

A fix belongs to the layer that owns the code, not to the branch you happen to be on:

```bash
gh stack down                 # or: gh stack checkout <branch>
# stage by path and commit the fix
gh stack rebase --upstack     # replay the layers above onto it
gh stack top
gh stack push
```

`--upstack` leaves the layers below the current one where they are, so when `main` has moved, run the full `gh stack rebase` before pushing. Verify the fixed layer and every layer above it before the push.

### Leave merging to the queue

Where a merge queue guards `main`, never run `gh stack merge` or `gh pr merge`. A linked stack enters the queue through its top pull request, which takes every layer beneath it along. Do not suggest queueing the bottom layer first; that only adds a wait and a second CI run.

When a lower layer has landed on its own, run `gh stack sync`. It rebases the remaining layers onto `main` without replaying the merged commits and pushes them, so verify those layers right after it.

## Validate the result

Confirm all of the following, and report anything you could not satisfy:

- the branch is not the default branch, and the default branch received no commit or push
- `git status` shows the unrelated modifications you found at the start, still unstaged and unchanged
- every commit carries an accurate `Assisted-by:` trailer and nothing else from the harness: no AI co-author trailer, no session link, no generated-with footer
- the verification commands for the changed area ran and passed
- the branch sits on the current `origin/main`, or, if you took the throwaway-checkout route, the remote branch does and you reported the local ref as not yet reconciled
- no throwaway worktree is left behind (`git worktree list`) and no body file remains
- every repository-specific requirement collected at the start is met: labels, extra sections, splitting, screenshots
- the pull request carries at most one `size/*` label: the returned one or one level above it with the reason in the Summary, the one it already had, or none, with the omission reported
- for a stack, every layer's pull request is based on the branch below it, and `gh stack link` reported the stack as created or up to date
- `gh pr view` shows the template's headings intact, an English Conventional Commits title, issue links that match the real relationship, the `Assisted-by:` trailer as the last line of the body, and no session link or footer anywhere in it

Report the pull request URL, the commands you ran, the checklist items you left unchecked, and any file you deliberately left out of the commit.
