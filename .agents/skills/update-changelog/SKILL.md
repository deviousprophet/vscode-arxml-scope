---
name: update-changelog
description: "Maintain CHANGELOG.md as Keep a Changelog for semantic versions. Load whenever touching or editing CHANGELOG.md, or when asked to update the changelog, prepare release notes, choose or bump a version, or finalize an untagged changelog draft. Applies updates in one pass without asking for approval."
---

# Update Changelog

Maintained as a [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) file for a project that follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## Efficiency contract

- **One pass:** inspect state, derive entries, edit, validate and report once. Never stop for approval.
- **No repeat work:** after the `[Unreleased]` section is updated for the current range, a later edit only
  merges the new change into that section. Do not re-run the full range analysis or re-validate unchanged
  sections unless `HEAD`, the latest tag or the package version changed, or a release was requested.
- **Local evidence is enough:** diff against the latest tag is authoritative. Skip GitHub PR lookups
  unless a change's intent is genuinely ambiguous from the diff.
- **Never** commit, tag or push on your own. That needs a separate explicit request.

## Modes

- **update** (default): rewrite `## [Unreleased]` from the net diff `<latest-tag>..HEAD`. No other file
  changes. Use this for any routine changelog touch or when the user says "update the changelog".
- **release**: only on an explicit release / cut-version request. Promote `[Unreleased]` to
  `## [X.Y.Z] - YYYY-MM-DD` and bump package versions.

When in doubt, use update mode.

## Keep a Changelog rules

- One dated section per release: `## [X.Y.Z] - YYYY-MM-DD` (ISO 8601), latest first, non-empty body.
- Keep `## [Unreleased]` at the top for upcoming changes.
- Sections appear in this order and only when non-empty: `Added`, `Changed`, `Deprecated`, `Removed`,
  `Fixed`, `Security`.
- Entries describe the **net observable difference** when upgrading from the previous release. Work
  introduced and then fixed, reworked or refined inside the same unreleased range produces ONE entry
  describing the final behavior; never log in-range development noise.
- Exclude tests, fixtures, CI, tooling, dependencies, version bumps, internal refactors and
  task bookkeeping. User-facing docs help find outcomes; they are not entries themselves.
- One user-visible outcome per bullet, one crisp sentence, capitalized start, no terminal period.
  Use backticks for UI labels, commands, formats and code identifiers. No PR numbers, hashes, author
  names or links.

### File header

`CHANGELOG.md` opens with exactly:

```markdown
# Changelog

All notable changes to the ARXML Scope extension will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).
```

If the header is missing, names another project or is a foreign scaffold, repair it and report the
repair.

## Update mode (default)

1. **Inspect once:**
   ```bash
   git status --short
   git describe --tags --abbrev=0 --match "v*" HEAD
   git log --reverse --format="%H%x09%s" <latest-tag>..HEAD
   ```
   Use the latest reachable `v*` tag as the exclusive base and `HEAD` as the inclusive end. If no
   reachable `v<semver>` tag exists, stop and ask for the intended base. Never overwrite unrelated
   work; candidate changes come from committed `<latest-tag>..HEAD` unless the user explicitly asks
   to log uncommitted work.
2. **Classify against the tag:** a feature/capability absent at the tag is `Added`; changed released
   behavior is `Changed` (`Deprecated`/`Removed` as appropriate); a fix to a released behavior is
   `Fixed` (`Security` for vulnerabilities); in-range noise is folded into the introducing entry or
   dropped. Verify presence at the tag only when unsure:
   `git show <latest-tag>:<path>` or `git diff <latest-tag>..HEAD -- <paths>`.
3. **Merge into `[Unreleased]`:** replace overlapping topics with the net-diff content, merge distinct
   topics, keep good existing wording. Only non-empty sections appear.
4. **Validate:** top heading is `## [Unreleased]`; sections are in the allowed order with no empty
   section; bullets follow the style rules; only `CHANGELOG.md` changed in update mode. Finish with
   `git diff --check`.

## Release mode (explicit request only)

1. Infer the next version from the latest tagged SemVer: breaking -> major, backward-compatible
   feature -> minor, fixes only -> patch, nothing qualifying -> report `Nothing new to log.` and stop.
   An explicit user-specified version wins.
2. If the newest changelog version has no matching tag, reassess that draft section from every
   qualifying change since the latest tag (preserve good wording, fix omissions/noise/version/date).
   Never modify a tagged release section.
3. Replace the `## [Unreleased]` heading with `## [X.Y.Z] - YYYY-MM-DD` (keep its content), then
   delete the now-empty `[Unreleased]` section. Fill the section from the range if it was empty.
4. Bump versions without scripts or tags:
   ```bash
   npm version <version> --no-git-tag-version --ignore-scripts
   ```
   `package.json` changes only the top-level `version`; `package-lock.json` only the top-level
   `version` and `packages[""].version`. Do not change release automation.
5. Validate against pre-edit `HEAD`:
   ```bash
   git diff -- CHANGELOG.md package.json package-lock.json
   git diff --unified=0 HEAD -- package.json package-lock.json
   node -e "const p=require('./package.json');const l=require('./package-lock.json');if(p.version!==l.version||p.version!==l.packages[''].version)process.exit(1)"
   node .github/scripts/extract-release-notes.mjs v<version>
   ```
   Check the exact heading and today's local date, reverse chronology, non-empty body and that only
   the allowed package fields changed. Release packaging strips `[Unreleased]` via
   `.github/scripts/strip-unreleased-changelog.mjs`; the release-note extractor requires the exact
   dated heading, a non-empty body and reverse chronology.

## Apply

Apply the update immediately after collecting the evidence. Do not wait for approval. Fix only
validation failures within skill-owned edits; never discard pre-existing user changes.

Report briefly: analyzed range, entries kept, candidates dropped/folded with one-line reasons, any
header repair, and the version bump when in release mode.
