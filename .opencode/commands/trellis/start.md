# Start Session

Initialize a repo workflow session. This platform has no session-start hook, so manually load the equivalent compact context by following these steps. The harness is repo-owned under `.trellis/` and `.opencode/`; read `.trellis/spec/constitution.md` for non-negotiables.

---

## Step 1: Current state
Identity, git status, current task, active tasks.

```bash
python ./.trellis/scripts/get_context.py
```

If this output includes an operational hint or error line, copy it verbatim when summarizing session context. Do not shorten operational command hints.

Read `.trellis/spec/constitution.md` before planning or editing.

## Step 2: Workflow overview
Compact Phase Index, request triage rules, planning artifact contract, and the step-detail command.

```bash
python ./.trellis/scripts/get_context.py --mode phase
```

Full guide in `.trellis/workflow.md` (read on demand).

## Step 3: Guideline indexes
Discover packages + spec layers, then read each relevant index file.

```bash
python ./.trellis/scripts/get_context.py --mode packages
cat .trellis/spec/guides/index.md
cat .trellis/spec/<package>/<layer>/index.md   # for each relevant layer
```

Index files list the specific guideline docs to read when you actually start coding.

## Step 4: Decide next action
From Step 1 you know the current task and status. Check the task directory:

- **Active task status `planning` + no `prd.md`** → Phase 1.1. Load the `trellis-brainstorm` skill.
- **Active task status `planning` + `prd.md` exists** → stay in Phase 1. Clarify unresolved decisions, tick the acceptance checklist, and use `.trellis/templates/` when adding artifacts. Lightweight tasks can be PRD-only; complex tasks need `design.md` + `implement.md`. Run the plan-review gate before `task.py start`.
- **Active task status `in_progress`** → Phase 2 step 2.1. Load the step detail:
  ```bash
  python ./.trellis/scripts/get_context.py --mode phase --step 2.1 --platform opencode
  ```
  Before reporting done, verify acceptance criteria with evidence and finish the Phase 3.3 converge/spec review.
- **No active task** → classify first by mode (trivial / bug fix / assessment / feature). Ask task-creation consent only for work that needs a task; if declined for a simple change, edit directly and run change-specific checks. Never create a task without consent.

---

## Skill routing (quick reference)

| User intent | Skill |
|---|---|
| New feature / unclear requirements | `trellis-brainstorm` |
| About to write code | `trellis-before-dev` |
| Done coding / quality check | `trellis-check` |
| Stuck / fixed same bug multiple times | `trellis-break-loop` |
| Learned something worth capturing | `trellis-update-spec` |

Full rules, modes, review gates and convergent checklists live in `.trellis/workflow.md`. Templates live in `.trellis/templates/`.
