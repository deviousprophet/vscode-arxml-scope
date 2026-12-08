---
name: create-pr
description: "Project-wide rules for creating, publishing, drafting, or updating a PR for this repository. Trigger on: 'open pr', 'create pull request', 'draft pr', 'publish branch', 'make a PR', or any similar request."
---

# PR Creation

Apply these rules to every pull request in this repository. This skill MUST be loaded and its instructions followed whenever the user asks to open, create, draft, publish, or make a PR — even if they also mention Trellis or other workflows.

## Preflight

1. Inspect branch, worktree, commits, remote, default base branch, and existing PRs.
2. Never stage or commit unrelated user changes.
3. Require authenticated GitHub access before pushing or creating the PR.
4. Push the existing feature branch; do not create a replacement branch unless currently on the default branch.
5. Create a draft PR unless the user explicitly requests ready-for-review.

## Title

- Use Conventional Commits style.
- Use the exact main work commit subject when one commit represents the PR.
- Ignore Trellis bookkeeping commits such as task archive and session journal commits when choosing the title.
- If no single commit represents the full diff, write one concise commit-style title.
- A user-supplied title overrides these defaults.

## Labels

Derive labels from the PR content, and only use labels that already exist in the repository. Resolve the current set first:

```bash
gh label list --limit 100 --json name --jq ".[].name"
```

| PR content | Labels |
|---|---|
| `feat:` | `enhancement` |
| `fix:` | `bug` |
| `perf:` | `enhancement` |
| `refactor:` | `cleanup` for behaviour-preserving restructuring, otherwise `code-quality` |
| `docs:` | `documentation` |
| `test:` | `code-quality` |
| `ci:` | `CI/CD`; add `github_actions` when `.github/workflows/**` changes |
| packaging or `build:` | `packaging` |
| dependency bump, Dependabot | `dependencies` |
| a security or vulnerability fix | `security` |

Scope labels: add `rust` for `rust/**`, `webview` for `src/webview/**` or `DESIGN.md`, `workspace-config` for `.vscode/**` or workspace settings, and `accessibility` only when the change is about accessibility.

Rules:

- Pick the primary type label plus at most two scope labels.
- Drop any label that is not returned by `gh label list`; never create labels.
- A user-supplied label set overrides the derivation.
- Apply the labels when creating the PR (`--label`) or immediately after (`gh pr edit <pr> --add-label`), and read them back with the title.

## Body

Body has exactly these sections:

```markdown
## Summary

<one short paragraph describing purpose and impact>

## Main changes

- <main change>
- <main change>
```

Rules:

- Include only summary and primary changes.
- Do not add Testing, Validation, Checks, Checklist, or test-result text.
- Do not mention Trellis task, archive, journal, or workflow bookkeeping unless that bookkeeping is the PR's main product change.
- Do not dump commit lists, implementation chronology, or low-level file inventories.

## Publish

1. Write the body markdown to a temporary `.md` file (e.g. `.git/PR_BODY.md`) using the `write` tool so that markdown formatting is preserved exactly.
2. Push with upstream tracking when needed.
3. Create the PR using `gh pr create --title "<title>" --body-file .git/PR_BODY.md --label "<label>" [--label "<label>"] --draft`. Use `--body-file` to avoid shell escaping issues with markdown content, and `--label` for the resolved labels (omit the flags when no label matches).
4. Create against the repository default branch unless the user specifies another base.
5. Read back PR title, body, labels, head, base, URL, and draft state after creation.
