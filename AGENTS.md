<!-- TRELLIS:START -->
# Repo Workflow Harness

These instructions are for AI assistants working in this project. The repository owns this
workflow harness under `.trellis/` and `.opencode/`; its rules live here and in the repo, not in an
external template.

- `.trellis/workflow.md` — right-sized triage, development phases, review gates, skill routing
- `.trellis/spec/constitution.md` — non-negotiable project rules (read before planning or editing)
- `.trellis/spec/` — package- and layer-scoped coding guidelines (read before writing code in a given layer)
- `.trellis/tasks/` — active task directories (PRDs, design, implementation plans, research, jsonl context); completed tasks are removed from disk
- `.trellis/templates/` — PRD, design, implementation and checklist templates

Before reporting completion, map each acceptance criterion to concrete evidence, run the
verification gates below and in the relevant spec testing page, and report any skipped check with
its reason.

Prefer the project commands when available (`/trellis:start`, `/trellis:continue`,
`/trellis:finish-work`) over manual steps. Reusable project skills live in `.agents/skills/` and
`.opencode/skills/`; agents and hooks live in `.opencode/agents/`, `.opencode/plugins/` and
`.opencode/lib/`.

This block is repo-owned. Edits outside this block are preserved.
<!-- TRELLIS:END -->

<!-- DESIGN.md:START -->
## Webview design

Webview markup and CSS follow [`DESIGN.md`](DESIGN.md). Read it together with
[`.trellis/spec/frontend/css-guidelines.md`](.trellis/spec/frontend/css-guidelines.md) before changing
the document tree, diff, toolbar, search or sidebar. `npm run design:lint` validates the document.

Layout changes also need visual verification in the Extension Development Host; see
[`.trellis/spec/frontend/testing.md`](.trellis/spec/frontend/testing.md).

<!-- DESIGN.md:END -->

<!-- VERIFICATION:START -->
## Verification

Before handing off: `npm run check-types`, `npm run lint`, `npm test` (includes the
engine vs TypeScript row parity suite in `src/test/parity`), `npm run engine:smoke`
and `npm run rust:test`. `npm run engine:build` stages the engine binary when it is
not built yet.

<!-- VERIFICATION:END -->

<!-- CHANGELOG:START -->
## Changelog

Whenever you touch `CHANGELOG.md`, load the `update-changelog` skill first. Check and apply the
update in one pass — do not stop for approval or repeat the full check for a follow-up edit.

<!-- CHANGELOG:END -->

<!-- OPEN-GH-PR:START -->
## Pull requests

Whenever opening, creating, updating, or relabeling a GitHub pull request, load the `open-gh-pr`
skill at `.agents/skills/open-gh-pr/SKILL.md` and follow it for preflight, title, body, labels and
publishing.

<!-- OPEN-GH-PR:END -->
