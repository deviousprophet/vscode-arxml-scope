# Prove the Details panel does not swallow Ctrl+S

## Goal

The Details panel has no save command of its own, and that is deliberate: edits reach the page's
shared draft through `previewEdit`, and `Ctrl+S` is bound once on `document` in the capture phase by
the editor page. Nothing tests that arrangement, so it has now been misread twice — once as dead
code worth deleting, once as a missing feature worth building. Close the gap with tests, not with a
second write path.

## Requirements

### R1. Prove the panel does not swallow the chord

- A behavioural test dispatches `Ctrl+S` on a real Details field built by the component, with a
  capture-phase listener registered on the document the way the page registers its own.
- It asserts the listener ran, that `defaultPrevented` is true, and that the field's own keydown
  handling did not consume the event first.
- This is the property that makes a per-panel commit path unnecessary, so it is the one to pin.

### R2. Prove the page still wires it where the claim depends on

- A page-wiring assertion in the style this repo already uses for `editorMonaco.ts` (`bootOrder.test.ts`
  reads the source rather than booting the page): the module registers a `keydown` listener on
  `document` with capture, and its handler reaches `requestSave`.
- It must fail if the binding moves onto the editor node, because that is the regression that would
  silently break saving from the panel.

### R3. Pin the boundary that makes the diff page irrelevant to this gesture

- Assert that the Details editor is mounted only by the editor page, so the diff page's
  `saveTargetSide` resolution cannot make this gesture fail from a panel that does not exist there.
- If a future change mounts Details on the diff page, this test must fail and force the decision.

### R4. No production behaviour change

- No change to `editorMonaco.ts`, `detailsEditor.ts`, `diffMonaco.ts` or any protocol message.
- No new dependency and no new page-boot harness. jsdom and the existing component helpers only.

## Non-goals

- Booting `editorMonaco.ts` in jsdom to drive a real save end to end. That needs Monaco, models and
  workers, and it is a harness project rather than a test.
- Adding a commit path or save command to the Details panel.
- Changing which page mounts the sidebar.

## Acceptance criteria

- The behavioural test fails if the Details input gains a capture-phase keydown handler that stops
  the event, and fails if the field's handler calls `preventDefault` on the chord before a page
  listener sees it.
- The page-wiring assertion fails if the `document` keydown binding loses its capture flag or stops
  calling `requestSave`.
- The boundary assertion fails if `setDetailsEditorHost` gains a second call site outside
  `editorMonaco.ts`.
- `npm run check-types`, `npm run lint`, `npm test` pass, with the new tests counted.
