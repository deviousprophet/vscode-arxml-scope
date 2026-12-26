# Finish Work

Wrap up the current session: run the finish gate, confirm the work is committed, and remove the completed task directory from disk. Nothing is archived or journaled. Code commits are NOT done here — those happen in workflow Phase 3.4 before you invoke this command.

## Step 1: Survey current state

```bash
python ./.trellis/scripts/get_context.py
python ./.trellis/scripts/task.py current --source
python ./.trellis/scripts/task.py list --mine
git status --porcelain
git log --oneline -5
```

Review the active task and any other tasks that look done (code merged, acceptance criteria met). If other active tasks look done but are not the current task, ask once whether to complete them this round too: "These N tasks look done — complete and remove them too? [y/N]". Default is no; the current active task is always handled in Step 3 regardless.

## Step 2: Finish gate — converge review

Before completing the task, confirm the Phase 3.3 converge review:

- Every acceptance criterion in `prd.md` has concrete evidence (test/command output or observed behavior), or a gap is listed explicitly.
- Relevant repository gates from `AGENTS.md` and the changed specs ran; skipped checks are stated with reasons.
- Durable lessons were written to `.trellis/spec/**` via `trellis-update-spec`, or the "nothing to update" judgment is recorded.

If any criterion is unverified or the tree still needs a fix, stop and return to Phase 2.2/3.3. Do not complete or remove the task until the finish gate is clear.

## Step 2.5: Sanity check — classify dirty paths

Run:

```bash
git status --porcelain
```

Filter out paths under the current task's `.trellis/tasks/<task>/` directory — that directory is removed in Step 3 and is not product work.

For each remaining dirty path, decide whether it belongs to **the current task** or to **other parallel work** (e.g., another terminal window editing the same repo). Heuristics:

- Paths referenced in the current task's `prd.md` / `implement.jsonl` / `check.jsonl` → current task
- Paths in code areas matching the task's stated scope, or that you remember editing this session → current task
- Paths in unrelated areas you have no recollection of touching this session → other parallel work

Then route:

- **Any remaining path looks like current-task work** — bail out with:
  > "Working tree has uncommitted code changes from this task: `<list>`. Return to workflow Phase 3.4 to commit them before running `/trellis:finish-work`."

  Do NOT run `git commit` here. Do NOT prompt the user to commit. The user goes back to Phase 3.4 and the AI drives the batched commit there.
- **All remaining paths look unrelated** (other parallel-window work) — report them once and continue to Step 3:
  > "FYI, dirty files outside this task's scope — leaving them for the other window: `<list>`."
- **Genuinely unsure** — ask the user once: "Are `<list>` this task's work I forgot to commit, or another window's? (commit / ignore)" — then route per their answer.

## Step 3: Complete task(s) and remove their directories

```bash
python ./.trellis/scripts/task.py complete <task-name>
```

At minimum: the current active task (if any). Plus any extra tasks the user confirmed in Step 1. Completion briefly marks `task.json.status=completed`, unlinks child parent references, clears runtime session pointers, runs `after_complete` hooks, and removes `.trellis/tasks/<task>/` from disk. No archive copy, journal entry, or automatic commit is produced.

If there is no active task and the user did not confirm any cleanup, skip this step.

## Step 4: Confirm final state

```bash
git status --porcelain
```

The completed task directory is gone and the working tree is clean except for unrelated parallel work reported in Step 2.5. There is no bookkeeping commit after the Phase 3.4 work commits.
