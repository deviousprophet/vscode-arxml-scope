# Implement

Two files, no production edits. Each slice ends green.

## 1. Behavioural test

- [ ] `src/test/webview/detailsSaveGesture.test.ts`, using `installMarkup` from `../pageTestUtils`
      and `detailsValueInput` / `resetDetailsEditorState` / `setDetailsEditorHost` from the component.
- [ ] Case A — *the page can claim it*: register `document.addEventListener('keydown', fn, true)`
      where `fn` records the event and calls `preventDefault()` + `stopPropagation()`; focus a real
      Details input; dispatch `new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true })`
      on the input. Assert `fn` ran once, that it saw `ctrlKey`, and that the event's
      `defaultPrevented` is true.
- [ ] Case B — *the panel stays passive*: with no page listener, dispatch the same event on the
      input and assert `defaultPrevented` is false, so the panel never claims the chord itself.
- [ ] Case C — *capture beats bubble*: register the page listener in capture and a recorder in
      bubble on the input; assert the capture recorder observed the event before the bubble one, so
      the ordering the design depends on is pinned rather than assumed.

## 2. Page-wiring assertions

- [ ] `src/test/webview/detailsSaveWiring.test.ts` in the `bootOrder.test.ts` style: read
      `src/webview/editorMonaco.ts` as text.
- [ ] Assert the module contains exactly one
      `document.addEventListener('keydown', handleSaveShortcut, true)` and that the third argument
      is `true` — the capture flag is the invariant.
- [ ] Assert `handleSaveShortcut`'s body calls `requestSave()` and calls `preventDefault()`.
- [ ] Assert `requestSave` has no focus guard: the slice between its declaration and the next
      top-level `function` must not mention `hasTextFocus` or `activeElement`.

## 3. Mount boundary

- [ ] In the same wiring test, assert `setDetailsEditorHost(` appears in exactly one production file
      under `src/webview`, and that it is `editorMonaco.ts`.
- [ ] Assert `src/webview/diffMonaco.ts` contains no `detailsEditor` and no `setDetailsEditorHost`,
      so the diff page's `saveTargetSide` cannot strand this gesture from a panel it does not mount.

## 4. Verification

- [ ] `npm run check-types`
- [ ] `npm run lint`
- [ ] `npm test` — the three new tests counted in the total.
- [ ] Revert check: temporarily move the binding to the editor node and confirm the wiring test goes
      red, then restore. Proves the assertion is not vacuous.

## Rollback points

Each slice is a new test file, so deleting the file reverts it. No production file changes.
