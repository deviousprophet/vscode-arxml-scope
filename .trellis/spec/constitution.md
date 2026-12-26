# Project Constitution

Durable, repo-wide rules for AI-assisted changes in this repository. Read this before planning or
editing code, alongside the package/layer specs under `.trellis/spec/` and the task files under
`.trellis/workflow.md`.

## 1. Sources of truth

- `AGENTS.md`, `DESIGN.md`, `.trellis/spec/**`, and `docs/contributor/TEST_PLAN.md` define the
  repository's working rules; verify behavior against the actual source and tooling output.
- If a document and the code disagree, fix the document in the same change or report the drift — do
  not build on the outdated claim.
- Keep one canonical home per fact. User behavior belongs in `docs/`, contributor/AI contracts belong
  in `.trellis/spec/`, and webview markup/design rules belong in `DESIGN.md`.

## 2. Spec-backed, right-sized work

- Behavior changes and non-trivial refactors follow the phases in `.trellis/workflow.md`: plan
  (requirements, clarification, design/plan artifacts, plan gate), execute (implement + quality
  check), finish (converge review, spec update, commit, completion and task-directory removal).
- Scale ceremony to the change. A small direct edit may skip a task only when the user agrees;
  bug fixes follow reproduce → root cause → fix → regression verify; larger work uses a task with
  `prd.md` and, when complex, `design.md` + `implement.md`.
- Persist decisions and evidence in files (`prd.md`, `design.md`, `implement.md`, `research/`).
  Chat context is ephemeral; completed task directories are removed after the finish gate.

## 3. Verification gates

- Run the repository checks required by `AGENTS.md` and the relevant spec testing page, plus
  change-specific tests/runs. A skipped or unavailable gate must be reported with its reason.
- Check every acceptance criterion against concrete evidence before marking a task complete or
  reporting success. Do not claim a pass you did not observe.
- Keep quality checks proportional to risk, but never omit a gate silently.

## 4. Design and content quality

- Follow the existing architecture, naming, and type/spec rules; avoid speculative abstractions.
- Webview markup, CSS, toolbar/layout or sidebar changes follow `DESIGN.md` and
  `.trellis/spec/frontend/css-guidelines.md`, and require visual verification in the Extension
  Development Host per `.trellis/spec/frontend/testing.md`.
- Documentation changes preserve the audience split in
  `.trellis/spec/guides/documentation-architecture-guide.md`: no build commands or internal
  invariants in user guides, and no duplicated contracts.

## 5. Safety and integration

- Never force-push, never push directly to `main`, and never discard user-authored changes. Leave
  unrelated dirty files untouched and mention them.
- Open pull requests through the `open-gh-pr` skill, using labels discovered from the remote rather
  than a hard-coded list.
- When touching `CHANGELOG.md`, follow the `update-changelog` skill.
- Record durable lessons back into `.trellis/spec/**` so later tasks inherit them.
