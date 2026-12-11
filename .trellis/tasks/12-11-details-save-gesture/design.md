# Design

## The decision

Two small tests and no production change, using the techniques this repo already has.

| Option | Why not |
| --- | --- |
| Boot `editorMonaco.ts` in jsdom and drive a real save | Needs Monaco, its models and workers under jsdom. The repo has never booted a page entry — all 44 webview tests import components directly. That is a harness project, and it would test Monaco at least as much as us. |
| Extract the shortcut rule into a pure module and unit-test it | Tests a predicate, not the property that matters. The claim is about *where the listener sits* (document, capture phase), which a pure predicate cannot express. |
| Add a save command to the panel and test that | Builds a second writer for one draft, which is the thing rule 7 exists to prevent. |
| **Behavioural test on the real component + page-wiring assertions** | Chosen. The real input proves the panel yields the chord; the wiring assertions prove the page is the one that claims it. |

## What each test owns

```
detailsSaveGesture.test.ts     the real Details input + a capture listener on document
                               -> the panel does not consume Ctrl+S
detailsSaveWiring.test.ts      editorMonaco.ts source, bootOrder.test.ts style
                               -> the page binds it on document, capture, and saves
                               -> Details is mounted by one page only
```

The split matters. A behavioural test cannot see which module registered the listener it observed,
and a source assertion cannot see how the DOM dispatches. Together they cover the claim; separately
each would be a test that passes for the wrong reason.

## Contracts pinned

- **Ordering.** A capture listener on `document` runs before the Details input's own bubble-phase
  listener, so the panel cannot claim the chord. The test asserts the observed listener ran and the
  event ended `defaultPrevented`.
- **Non-claim.** With no page listener present, the Details input must not `preventDefault` a `Ctrl+S`
  itself. This is the negative half: the panel must stay passive.
- **Placement.** `document.addEventListener('keydown', handleSaveShortcut, true)` — the capture flag
  is load-bearing and is what a careless refactor drops first.
- **Single mount.** `setDetailsEditorHost` is called by `editorMonaco.ts` only.

## Why source assertions are acceptable here

`bootOrder.test.ts` already reads `editorMonaco.ts` as text to pin an ordering invariant that cannot
be observed without booting the page. This follows that precedent rather than inventing one. The
assertions are deliberately narrow — one binding, one call, one call site — so they break when the
wiring changes and not when formatting does.

## Compatibility and rollback

- Test-only. No production file is touched, so rollback is deleting the files.
- No new dependency: `installMarkup` (jsdom) already backs the sibling component tests.

## Risks

- The behavioural test must dispatch a *cancelable* event; an event constructed without
  `cancelable: true` reports `defaultPrevented === false` and the assertion would be vacuous.
- `stopPropagation` in capture phase prevents the event from reaching the input's own listener, so
  "the field did not handle it" must be asserted through `defaultPrevented` and an observed
  listener, not by asserting the field's handler was not reached — that is a consequence of the
  mimic's own `stopPropagation`.
