# Monaco upgrade runbook

Repeatable procedure for moving the pinned `monaco-editor` release. The contract it
must leave behind is the manifest in [`diff-parity.md`](./diff-parity.md); this page is
the order of operations, the commands and the rollback.

The 0.14.2 run (Monaco `0.57.0` → `0.58.0`, VS Code `1.125` → `1.148`) is the reference:
the patch body applied unchanged and only its filename moved, while the version,
integrity, six file hashes, the parity test and the VS Code version references changed.
Use it as the shape of the diff, not as a promise that the next patch applies cleanly.

## What a bump may change

| File | Why |
|---|---|
| `package.json` (`dependencies.monaco-editor`) | Exact pin. Never a range. |
| `package-lock.json` | `node_modules/monaco-editor` `version` and `integrity` for the tarball. |
| `patches/monaco-editor+<version>.patch` | Renamed to the installed version; body rebased if upstream moved the patched code. |
| `.trellis/spec/frontend/diff-parity.md` | VS Code/`monaco-editor` versions, integrity, six hashes, patch path. |
| `src/test/webview/diffCodeParity.test.ts` | Test title (VS Code version), version/integrity/pin, hash map, patch path. |
| `.trellis/spec/frontend/{monaco,editor-lifecycle}.md` | Version references in prose. |

Do not hand-edit `node_modules`; the checked-in patch is the source of truth. Do not
touch the ARXML adapters (`src/webview/diffMonaco.ts`,
`src/webview/monaco/diffGutterActions.ts`, `diffGutterAvailability.ts`) unless the
upgrade forces it — a bump that needs adapter edits is a parity change, not a rebuild.

## 1. Establish the baseline

Work on a clean branch and from a clean install:

```bash
git status
npm ci
npm test -- --grep "VS Code diff source contract"
```

`npm test` runs `pretest` (`compile-tests` + `compile`) first, then the filtered
extension-host suite. The baseline must pass; a red baseline is not a rebase result.

Record the current values from `package-lock.json`
(`packages["node_modules/monaco-editor"].version` / `.integrity`) and the six rows in
[`diff-parity.md`](./diff-parity.md#upstream-files), so rollback has a target.

## 2. Move the pin

1. Find the VS Code release the new `monaco-editor` mirrors (the package changelog) and
   keep that mapping in the header of `diff-parity.md`.
2. Set the exact version in `package.json`:

   ```json
   "dependencies": { "monaco-editor": "0.58.0" }
   ```

3. Install so the lock file resolves the new tarball:

   ```bash
   npm install
   npm ls monaco-editor
   ```

4. Read the lock entry and confirm it is not a stale reuse:

   ```bash
   node -e "const l=require('./package-lock.json');const m=l.packages['node_modules/monaco-editor'];console.log(m.version);console.log(m.integrity)"
   ```

   The `integrity` is the registry `sha512` of the tarball; copy it verbatim into the
   manifest and the parity test. If `npm install` kept the old lock entry, remove the
   package from the lock and install again rather than editing the hash by hand.

   `patch-package` runs from `postinstall`. A stale patch filename is simply not applied,
   so the install succeeds while the gutter patch is missing. Confirm the patch applied
   in the next step; never assume `postinstall` failed loudly.

## 3. Rebase and rename the patch

`patch-package` selects `patches/<package>+<installed-version>.patch`. Do the rename
first so the generated file lands under the right name; the body may still be the old
one until it is regenerated.

1. Inspect the old patch and list its files. The reference run patches exactly:

   - `.../diffEditor/features/gutterFeature.js`
   - `.../diffEditor/.../diffEditorViewZones.js`
   - `.../platform/actions/browser/toolbar.js`

2. Apply the old body to the new `node_modules` state and resolve any rejected hunks:

   ```bash
   git mv patches/monaco-editor+0.57.0.patch patches/monaco-editor+0.58.0.patch
   git apply --reject patches/monaco-editor+0.58.0.patch
   ```

   `git apply --reject` applies the hunks that still match and writes a `.rej` file beside
   each rejected one. Fix the rejected hunks in `node_modules` by hand, keep the same
   behaviour, then delete the `.rej` files before regenerating.

3. Regenerate the patch from the working `node_modules`:

   ```bash
   npx patch-package monaco-editor
   ```

4. Review the result as code, not as a blob:

   ```bash
   git diff --stat
   git diff -- patches/monaco-editor+0.58.0.patch
   ```

   Keep only the three intended files and the hunks that implement the behaviour above.
   If upstream rewrote the file, the regenerated diff will be larger; that is acceptable
   only when every hunk is still one of those three behaviours. If the reference run
   moved the file with no body change, the patch should be a pure rename.

5. Prove the patch is what `npm ci` will install:

   ```bash
   rm -rf node_modules
   npm ci
   npx patch-package --error-on-fail
   ```

   `npm ci` must exit 0 and the patch must apply without rejects on a fresh tree.

## 4. Recompute the file hashes

The parity test hashes the six files after patching, normalising CRLF to LF so a Windows
checkout matches Linux CI. Recompute exactly the same way:

```bash
node -e "const{createHash}=require('crypto'),{readFileSync}=require('fs');for(const f of process.argv.slice(1)){const t=readFileSync(f,'utf8').replaceAll('\r\n','\n');console.log(createHash('sha256').update(t,'utf8').digest('hex')+'  '+f)}" \
  node_modules/monaco-editor/esm/vs/editor/browser/widget/diffEditor/features/gutterFeature.js \
  node_modules/monaco-editor/esm/vs/editor/browser/widget/diffEditor/components/diffEditorSash.js \
  node_modules/monaco-editor/esm/vs/editor/browser/widget/diffEditor/diffEditorWidget.js \
  node_modules/monaco-editor/esm/vs/editor/browser/widget/diffEditor/diffEditor.contribution.js \
  node_modules/monaco-editor/esm/vs/editor/browser/widget/diffEditor/components/diffEditorViewZones/diffEditorViewZones.js \
  node_modules/monaco-editor/esm/vs/platform/actions/browser/toolbar.js
```

Update all six rows in [`diff-parity.md`](./diff-parity.md#upstream-files) and the
`expected` map in `src/test/webview/diffCodeParity.test.ts`. The three patched files
(`gutterFeature.js`, `diffEditorViewZones.js`, `toolbar.js`) and the three untouched
release files must all be updated together.

## 5. Update the parity contract and run it

In `src/test/webview/diffCodeParity.test.ts` and
[`diff-parity.md`](./diff-parity.md):

- the VS Code version in the test title and the manifest header,
- `monaco.version`, `monaco.integrity` and `pkg.dependencies['monaco-editor']`,
- the patch path,
- the six hashes,
- `patch-package` dev dependency and the `postinstall` script if the upgrade changes
  them (the reference run kept `^8.0.1` and `patch-package`).

A dependency bump is expected to fail this suite until every row above is updated. Run:

```bash
npm test -- --grep "VS Code diff source contract"
npm run check-types
npm run lint
```

`diffCodeParity.test.ts` also asserts the source contracts around the patch (commands,
menu ids, scoped context keys, gutter availability, folded fillers and the compact find
tooltip), so a real upstream behaviour change surfaces here rather than only in the
rendered page. The ladder and full-suite rules are in [`testing.md`](./testing.md).

## 6. Preview audit

The static contracts do not prove placement. Capture the affected states before calling
the bump done:

```bash
node .agents/skills/ux-review/scripts/preview/shotWebview.mjs --list
node .agents/skills/ux-review/scripts/preview/shotWebview.mjs --state diff-merge
node .agents/skills/ux-review/scripts/preview/shotWebview.mjs --state diff-removed
node .agents/skills/ux-review/scripts/preview/shotWebview.mjs --state diff-added
node .agents/skills/ux-review/scripts/preview/shotWebview.mjs --state diff-collapsed
node .agents/skills/ux-review/scripts/preview/shotWebview.mjs --state diff-one-sided
node .agents/skills/ux-review/scripts/preview/shotWebview.mjs --state editor-find
```

Check the emitted `.audit.json` for the state: zero placement violations, the gutter
offers the copy direction the hunk permits (never both on a one-sided hunk), the hunk
toolbar does not clip at `toolbar-640` / `toolbar-800`, folding leaves no diagonal
filler, and the native find control keeps its compact tooltip. The invariants are in
[`preview-audit.md`](./preview-audit.md); the human state table and limits are in
[`.agents/skills/ux-review/references/WEBVIEW_PREVIEW.md`](../../../.agents/skills/ux-review/references/WEBVIEW_PREVIEW.md).
Run the full state set (no `--state`) before the integration gate. Any layout change
deserves eyes, not only a green geometry check.

## 7. Rollback

The bump is a dependency-only change: revert it as a unit, reinstall, and prove the old
contract. There is no persisted data to migrate and no compatibility window to keep.

- Whole bump: `git revert <bump-commit>` (or restore the branch), then
  `rm -rf node_modules && npm ci`.
- Uncommitted / partial: restore every file the bump touched before reinstalling:

  ```bash
  git checkout -- package.json package-lock.json patches \
    .trellis/spec/frontend/diff-parity.md \
    .trellis/spec/frontend/monaco.md \
    .trellis/spec/frontend/editor-lifecycle.md \
    src/test/webview/diffCodeParity.test.ts
  rm -rf node_modules && npm ci
  ```

Then verify the rollback is real, not just a file restore:

```bash
npm ls monaco-editor
npx patch-package --error-on-fail
npm test -- --grep "VS Code diff source contract"
node .agents/skills/ux-review/scripts/preview/shotWebview.mjs --state diff-merge
```

`npm ls` must show the old version, the patch must apply, the parity suite must pass and
the diff-merge audit must be clean. If `npm ci` left a modified `node_modules`, delete it
and repeat rather than trusting the first exit code.

## Reference run: 0.14.2 / Monaco 0.58.0

| Item | Value |
|---|---|
| `monaco-editor` | `0.58.0` (exact) |
| VS Code | `1.148.0` |
| npm integrity | `sha512-Lj5hlfT4zdM5GSG9VxTHslWnwibGBvO6d9Mq/+9zmb1CkTZnib4+uAZUKl1zg+tMHRgY2OGax6hHKZNBtldR1g==` |
| Patch | `patches/monaco-editor+0.58.0.patch`, renamed from `+0.57.0`, body unchanged |
| Verification | `diffCodeParity.test.ts` plus the `diff-merge` / `diff-collapsed` / `editor-find` previews |
