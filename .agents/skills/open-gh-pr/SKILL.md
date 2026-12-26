---
name: open-gh-pr
description: "Project rules for opening, publishing, drafting, or updating a GitHub pull request for this repository. Trigger on: 'open pr', 'create pull request', 'draft pr', 'publish branch', 'make a PR', 'update PR', 'add/remove labels', or any similar request."
---

# Open GitHub PR

Apply these rules to every pull request in this repository. Load this skill whenever the user asks to open, create, draft, publish, update or relabel a PR — even if they also mention Trellis or other workflows.

## Preflight

1. Inspect branch, worktree, commits, remote, default base branch, and existing PRs.
2. Never stage or commit unrelated user changes.
3. Require authenticated GitHub access (`gh auth status`) before pushing, editing or creating the PR.
4. Push the existing feature branch; do not create a replacement branch unless currently on the default branch.
5. Create a draft PR unless the user explicitly requests ready-for-review.

## Title

- Use Conventional Commits style.
- Use the exact main work commit subject when one commit represents the PR.
- Ignore Trellis bookkeeping commits when choosing the title.
- If no single commit represents the full diff, write one concise commit-style title.
- A user-supplied title overrides these defaults.

## Labels

Resolve the labels that actually exist on the remote first; do not assume this repository uses any fixed label names or a fixed number of labels.

```bash
gh label list --limit 200 --json name,description
```

Pick labels from the returned set by matching each label's `name` and `description` to the PR's type, affected areas, risk and user-visible outcome. For example, a feature may map to a feature/enhancement label, a fix to a bug label, and a change under `rust/**` to a Rust label — but use the remote's real names, not defaults from this document.

Rules:

- Use only labels returned by `gh label list`; never create labels. If the user requests a label that does not exist, report it instead of creating it.
- Select as many genuinely relevant existing labels as the remote supports; avoid redundant, near-duplicate or unrelated labels, and do not stack conflicting ones.
- A user-supplied label set overrides the derivation; still restrict it to labels that exist on the remote unless the user explicitly asks to create a new one.
- When updating an existing PR, first read its current labels (`gh pr view <pr> --json labels`), then add or remove only what is needed for the change:
  ```bash
  gh pr edit <pr> --add-label "<label>" --remove-label "<label>"
  ```
- On creation, pass labels with repeated `--label "<label>"` flags (omit the flags when no label matches).
- Read back PR title, body, labels, head, base URL and draft state after creating or editing, and verify the labels match the remote set.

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
- Do not mention Trellis task or workflow bookkeeping unless that bookkeeping is the PR's main product change.
- Do not dump commit lists, implementation chronology, or low-level file inventories.
- For an existing PR, update only the sections affected by the new changes; preserve the rest unless the user asks for a rewrite.

## Publish

1. Write the body markdown to a temporary `.md` file (e.g. `.git/PR_BODY.md`) using the `write` tool so that markdown formatting is preserved exactly.
2. Push with upstream tracking when needed.
3. Create the PR using:
   ```bash
   gh pr create --title "<title>" --body-file .git/PR_BODY.md [--label "<label>"]... --draft
   ```
   Use `--body-file` to avoid shell escaping issues with markdown content. Create against the repository default branch unless the user specifies another base.
4. Read back PR title, body, labels, head, base, URL, and draft state after creation or editing.
