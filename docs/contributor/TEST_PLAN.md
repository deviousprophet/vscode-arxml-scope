# Test Plan

The regression plan for every feature in the extension. It is deliberately broader
than the current suites: each area lists what is covered today and the edge cases that
must be added. Use the IDs (`SCAN-01`, `MERGE-04`, …) in test names so a failure points
at the plan row.

This page is the human regression plan: layers, gates, cases and known gaps. Agent
execution rules (what to run, how to audit a preview, how to cite a row) live in
[`testing.md`](../../.trellis/spec/frontend/testing.md). The executable preview workflow
lives in the [`ux-review` Preview mode](../../.agents/skills/ux-review/SKILL.md).

## Layers and commands

| Layer | What it proves | Command |
|---|---|---|
| Core unit | pure scanner/model/rows/index/diff/merge logic | `npm test` (`src/test/core`) |
| Webview DOM | the bundled page, its components and the host↔page protocol in jsdom | `npm test` (`src/test/webview`) |
| Webview visual | seeded production pages rendered, audited and captured in headless Chrome/Edge; the runner fails on a placement violation | `ux-review` Preview mode: `scripts/preview/shotWebview.mjs` (see [preview states and limits](../../.agents/skills/ux-review/references/WEBVIEW_PREVIEW.md)) |
| Extension integration | real VS Code: panels, edits, undo, watchers, diagnostics | `npm test` (`src/test/extension`) |
| Rust core | parse, ids, rows, edit plans, merge index, digests | `cargo test --workspace` |
| Engine process | protocol, lifecycle, byte-for-byte row parity with the TypeScript oracle | `npm run engine:smoke`, `npm test` (`src/test/parity`) |
| Performance | ceilings and payload sizes on the 20–26 MiB fixtures | `npm run benchmark` |
| Rust index performance | build, query, update and retained heap on the synthetic 1 MiB and 54 MiB workspaces | `npm run benchmark:index` (see [BENCHMARKS.md](BENCHMARKS.md)) |
| Local sample | a real private ARXML, never committed | `ARXML_SCOPE_SAMPLE=… npm run benchmark sampleFile` |

Run order for a change: `check-types` → `lint` → `cargo test`/`clippy`/`fmt` →
`npm test` → the area benchmarks. For any toolbar, gutter or row-layout
change, also run the `ux-review` Preview mode (`scripts/preview/shotWebview.mjs`); it exits
non-zero on a placement violation.

## Regression gates

| Touched area | Must run |
|---|---|
| `core/ecuc/*` | core scanner/rows/order/validate suites, row parity (`src/test/parity`), `ecucLargeFile`, `engineEdit` |
| `core/diff/*` | `diffModel` (43 tests), `wordDiff`, `diffSemantic`, `renameScale`, `diffPage`; the `diffCodeParity` source contract when the Monaco surface changes ([diff-parity.md](../../.trellis/spec/frontend/diff-parity.md)) |
| `core/index/*`, `host/indexService` | engine window, `IndexService` race/rebuild, golden index parity, `validation` |
| `host/ecucEdit`, `host/ecucStructureEdit` | `editing`, `structureEdit`, `rescan`, `planMerge` |
| `host/engine/*`, `rust/*` | `engine` suites, `engine:smoke`, row parity (`src/test/parity`), `engineEdit` |
| `webview/*` | page + component suites for the touched component, `protocol`; the `ux-review` Preview mode for layout changes |
| `commands.ts`, manifests | `activation`, `menus`, `compare`, `reveal` |
| copy modules | `planCopy`, `planMerge` (extension), `copyDirty`, `minimalEdit`, `copyBenchmark` |

## SCAN — scanner and model

Covered: every fixture's expected model, SYSC-REF inline, DEST capture, ranges, CDATA
empty, namespace prefixes, layout independence, stray end tags.

| ID | Case | Expected |
|---|---|---|
| SCAN-01 | CRLF and lone-CR documents | ranges are UTF-16 offsets into the exact bytes; no `\r` swallowed into text |
| SCAN-02 | UTF-16LE/BE file with BOM (decoded by the index too) | same model as the UTF-8 twin |
| SCAN-03 | astral character before a value | value range lands on the same characters, not shifted by one |
| SCAN-04 | attribute containing `>` and `'`/`"` | tag end is quote-aware; the model keeps the attribute |
| SCAN-05 | CDATA with `]]` inside text and a `>` in content | section skipped, no stray range |
| SCAN-06 | `<VALUE/>`, `<VALUE></VALUE>`, `<VALUE> </VALUE>` | all three keep an empty display value and fall back to their element range for edits |
| SCAN-07 | 10,000-deep nesting | scans without stack overflow (iterative) |
| SCAN-08 | unknown, unterminated and out-of-range entities | decode leaves them verbatim, never throws |
| SCAN-09 | DOCTYPE with internal subset and `>` inside it | declaration skipped exactly once |
| SCAN-10 | two sibling containers with one SHORT-NAME | both captured, distinct ranges |

## ID — node identity

Covered: ordinal disambiguation, sort independence, stability across re-scan, rename
prediction.

| ID | Case | Expected |
|---|---|---|
| ID-01 | three duplicate siblings, middle one deleted | remaining ids keep their ordinals except the shifted one; next edit still resolves |
| ID-02 | rename to a sibling's name, then edit the renamed one | refused or resolves to the right node; never the sibling |
| ID-03 | ids across a `sort: declaration` change | identical |
| ID-04 | module id with a `|` or `#` in a short name | id round-trips and resolves |
| ID-05 | param under a renamed container | child ids follow the container id; predicted id matches after re-scan |

## ROW — rows and ordering

Covered: DFS order, subtree invariants, posinset, labels/meta, formats, haystack,
sort exceptions, conditional disable, references.

| ID | Case | Expected |
|---|---|---|
| ROW-01 | negative, `0x`, `0b`, 64-bit and padded values | Decimal/Hex/Binary formats exactly as legacy, no precision loss |
| ROW-02 | Boolean parameter with `TRUE`/`False` | valueKind boolean; formats none; shown bare |
| ROW-03 | empty container and container with only a reference | `empty` flag and subtreeSize correct |
| ROW-04 | module with no containers | module row `hasChildren:false`, `subtreeSize:0` |
| ROW-05 | reference with two context paths | `context` chip and contextPaths order |
| ROW-06 | annotation with label only, text only, neither | comment line rules match |
| ROW-07 | false condition on an ancestor and true on the child | child disabledBy `ancestor`, not `self` |
| ROW-08 | `sortExcept` tail inside a longer path | exception applies by tail only |
| ROW-09 | sort all with identical keys | stable, declaration order preserved |
| ROW-10 | reference-dense fixture (engine vs TypeScript) | identical rows through the bucketed suffix lookup |

## COND — SW-SYSCOND and conditions

Covered: precedence, three-valued logic, missing symbols, literals, tail lookup, caps,
tooltips.

| ID | Case | Expected |
|---|---|---|
| COND-01 | `!(A) && B` and `!A && B` | same result; unary binds tighter |
| COND-02 | `"1" == 1`, `true == 1` | string/boolean vs number is unknown, never equal; two numeric spellings compare as numbers |
| COND-03 | two constants with one tail | unresolved; the referenced symbol is listed once (candidate list is a known gap) |
| COND-04 | 200 entries + one more | the first 200 are kept and the rest are dropped (the notice is a known gap) |
| COND-05 | quoted value with escapes and an unterminated quote | escapes decoded; unterminated is a parse reason |
| COND-06 | condition text with a raw `&amp;` entity | decoded before evaluation |

## EDIT — value editing

Covered: numeric/textual, empty/self-closing, CDATA refusal, escaping, unchanged,
invalid, undo, CRLF, raw `>`, attribute `>`, stale region, engine fast path.

| ID | Case | Expected |
|---|---|---|
| EDIT-01 | same value edited twice in a row | second edit plans against shifted ranges and succeeds |
| EDIT-02 | edit at the very start/end of the file | offsets clamp, one buffer change, no corruption |
| EDIT-03 | value containing `&`, `<`, `>`, quotes | written escaped once; row shows decoded text |
| EDIT-04 | value changed by an external editor between plan and write | refused, no partial write |
| EDIT-05 | engine fast path vs the host's TypeScript panel path for the same edit | identical bytes and identical row; there is no core fallback |
| EDIT-06 | 20 rapid edits | no range drift; final file equals the last value |
| EDIT-07 | edit that makes the line longer than 10k | one line, no wrapping injected |
| EDIT-08 | undo/redo after an engine-path edit | restores bytes and rows |
| EDIT-09 | panel cannot open an engine handle | the session stays on the host row/edit path, no core fallback and no error |
| EDIT-10 | edit with a UTF-16 surrogate pair in the value | offsets stay correct |

## FIELD — container short name and definition ref

Covered: inner-text replacement, grammar, unchanged, rename prediction, DEST preserved.

| ID | Case | Expected |
|---|---|---|
| FIELD-01 | rename to an existing sibling name | allowed at this layer, duplicate reported by validation after |
| FIELD-02 | definition-ref with hyphens/dots per segment | accepted (structure only) |
| FIELD-03 | field text backed by CDATA | refused with the same message as value CDATA |
| FIELD-04 | rename of a nested container | descendants' ids follow; selection stays |
| FIELD-05 | field edit on a module | refused (module renames renumber everything) |

## STRUCT — delete and duplicate

Covered: line spans, subtree copy, unique name suggestion, CDATA refusal, moved bytes,
undo.

| ID | Case | Expected |
|---|---|---|
| STRUCT-01 | delete the first/last element in a parent | indentation and one line break removed; neighbours intact |
| STRUCT-02 | delete a container holding the only reference | no dangling blank line |
| STRUCT-03 | duplicate a container whose children have conditions | conditions and annotations copied verbatim |
| STRUCT-04 | duplicate on a CRLF file | inserted block uses CRLF |
| STRUCT-05 | duplicate name collision after another duplicate | suggestion increments again |
| STRUCT-06 | inline element (same line as a sibling) | delete removes only the element range |

## NAV — reveal, follow, references

Covered: range selection, focus modes, same-file/cross-file follow, ambiguity, command
entry points, reference list.

| ID | Case | Expected |
|---|---|---|
| NAV-01 | reveal from a cursor in text content vs markup | element vs innermost node chosen consistently |
| NAV-02 | follow to a target in a file that is not open | opens at the row/range; no editor churn |
| NAV-03 | ambiguous suffix with one local copy | local copy wins (index rule) |
| NAV-04 | follow from a node whose target was deleted | refusal reason, no navigation |
| NAV-05 | references for a parameter with zero references | empty list, no notice |

## DETAIL — Details panel

Covered: field order, boolean select, inline refusal, Tab, disabled fields.

| ID | Case | Expected |
|---|---|---|
| DETAIL-01 | definition with multiplicity and literals | rows in the documented order, absent fields omitted |
| DETAIL-02 | refusal from the engine path | typed text kept, field marked invalid, one reason |
| DETAIL-03 | Tab from the last field of the last row | focus leaves the panel, no trap |
| DETAIL-04 | selection moves while a draft is open | draft cancelled, no ghost write |

## TREE — document surface

Covered: Monaco model mapping, folding, line identity, copy, sticky scroll, large-file
virtualization.

| ID | Case | Expected |
|---|---|---|
| TREE-01 | collapse a container whose selected row is hidden | the selection stays; the nearest visible ancestor is shown |
| TREE-02 | one-row `documentPatch` | store and synthetic line update in place, no full model rebuild |
| TREE-03 | patch, then fold/unfold | line map and folding ranges stay consistent |
| TREE-04 | 150k rows scroll to the end and back | Monaco window rebuilds, no height drift |
| TREE-05 | copy a multi-row selection | one line per display row, Document indentation preserved |
| TREE-06 | sticky scroll at the end of the file | scope header stays valid (the model keeps one trailing newline) |
| TREE-07 | out-of-order row batches | wait for the gap and install the sequence once |
| TREE-08 | in-order row batches across calls | every chunk accumulates, nothing is dropped |
| TREE-09 | empty final row batch | completes an empty row store |
| TREE-10 | row batch from an older revision | dropped |
| TREE-11 | begin() with an incomplete previous sequence | previous sequence dropped |
| TREE-12 | open, edit, save and revert above the TextDocument ceiling | works without a TextDocument (opt-in proof) |

## SEARCH — search

Covered: Enter-only, F3, collapsed matches, header rows, gaps, chunked engine, clear.

| ID | Case | Expected |
|---|---|---|
| SEARCH-01 | query matching only meta text (condition/annotation) | row found via haystack |
| SEARCH-02 | clear while a chunked search is running | results discarded, no late paint |
| SEARCH-03 | search after a documentPatch | patched haystack is used |
| SEARCH-04 | 100k rows, query with one match at the end | completes within the engine budget |

## CPANEL — conditions panel

Covered: drafts, save/cancel, duplicates, invalid names, clear, discovery, persistence.

| ID | Case | Expected |
|---|---|---|
| CPANEL-01 | Save a name that becomes scanned after a reload | row loses Remove, keeps value |
| CPANEL-02 | Clear values with a draft open | draft survives, committed values clear |
| CPANEL-03 | 200 rows then Add | refused with the cap message |

## INDEX — workspace index

Covered: load/remove, split packages, ambiguity, globs, max size, encodings, watcher,
rebuild race, reverse map invalidation, replay after an engine restart.

| ID | Case | Expected |
|---|---|---|
| INDEX-01 | file renamed (create+delete) in one watch burst | one contribution, no duplicate paths |
| INDEX-02 | excluded file that becomes unexcluded | picked up on rebuild, not before |
| INDEX-03 | same file saved twice within the debounce | one reindex |
| INDEX-04 | index disabled then enabled mid-build | no stale generation served |
| INDEX-05 | reference map after 50 edits to one target file | equals a fresh build |
| INDEX-06 | file larger than `maxFileSizeMB` | background discovery skips and reports it; an explicitly opened editor buffer indexes |

## VALID — validation

Covered: severities, caps, cross-file modes, multiplicity, required, duplicates, ranges,
DEST, refs, fragment mode.

| ID | Case | Expected |
|---|---|---|
| VALID-01 | severity changed while diagnostics are published | republished without a reindex |
| VALID-02 | cap 0 (unlimited) | no summary diagnostic |
| VALID-03 | module definition missing but children resolvable | one module diagnostic, children not spammed |
| VALID-04 | cross-file duplicate where one file is excluded | not reported |
| VALID-05 | index notification storm during a pass | one publish, one coalesced rerun, spinner hidden |
| VALID-06 | a newer snapshot settles while the previous result is published | the newest rows win |
| VALID-07 | budget expires mid-pass | the live accumulator holds the diagnostics collected so far |
| VALID-08 | pass exceeds the time budget | outcome `incomplete`, note recorded, spinner hidden |
| VALID-09 | snapshot rejects or times out | outcome `failed`, reason recorded, spinner hidden |
| VALID-10 | empty workspace | published cleanly, no busy loop, spinner hidden |
| VALID-11 | engine index queue busy at pass start | `index busy` note on the last pass |
| VALID-12 | Show Validation Status command | report carries state, counts, outcome and last error |

## FEAT — text features

Covered: symbols order, definition cross-file, hover, links, index disabled/excluded.

| ID | Case | Expected |
|---|---|---|
| FEAT-01 | definition ref into an excluded file | no definition, no crash |
| FEAT-02 | hover on a value token | shows the documented text, not markup |

## TEXT — text features in the engine

Covered: the engine `text.*` family, the oracle parity suite, UTF-16 offsets on
BOM/CRLF/entity/multi-byte input, unsaved-buffer versioning and engine-only providers.

| ID | Case | Expected |
|---|---|---|
| TEXT-01 | `text features parity: symbols and tokens match on every fixture` | identical symbol trees and token ranges for every committed fixture |
| TEXT-02 | `text features parity: links and hover match the oracle formatting` | identical links and hover markdown, including the unresolved fallback |
| TEXT-03 | `text features parity: offsets survive BOM, CRLF, entities and multi-byte text` | token and symbol ranges stay in UTF-16 units for all variants |
| TEXT-04 | `the engine text family answers every command shape` | `text.open`, `text.symbols`, `text.token`, `text.links`, `text.hover` and `text.close` answer through `CoreEngine` |
| TEXT-05 | `an unsaved buffer edit reaches the engine before save` | the provider sees the new symbol name from the dirty buffer |
| TEXT-06 | `find references on a container short name lists the reference value` | `text.token` returns the element span and `index.referencesFor` answers it |


## DIFF — semantic diff

Covered: 43 model tests, pairing, renames, duplicates, word diff, contexts, hidden
regions, navigation, refresh, limits, headers, a11y, swap, search, Monaco body.

| ID | Case | Expected |
|---|---|---|
| DIFF-01 | both sides renamed to the same name, different children | one changed pair, not remove+add |
| DIFF-02 | two-file pairing after the three-way merge was removed | two-file pairing is covered by DIFF-01 and the diff-model suite |
| DIFF-03 | file > pair budget | `semanticLimitReason` set, UI says so |
| DIFF-04 | toggle strict/semantic after a refresh | cache invalidated correctly |
| DIFF-05 | 1,200-row document with all rows changed | windowing keeps the frame budget |
| DIFF-06 | one-sided module | the missing side has no model line and uses Monaco's native diagonal fill |
| DIFF-07 | built-in hunk toolbar | only Copy Block to Left/Right are registered; no Revert Block and no custom arrow overlay |
| DIFF-08 | Next/Prev diff through every change, before and after Swap | each press moves one adjacent change, wraps at the ends and never repeats the current change |
| DIFF-09 | collapse a diff container from either side | both panes keep the full node header and `⋯` hint, child rows hide, the fold starts on the node line, and a glyph dot marks hidden differences |
| DIFF-10 | deep-scroll the diff | the sticky header shows the full module/container text, not `{` or an empty widget |
| DIFF-11 | collapse a shared container with a one-sided child | no visible diagonal-fill gap while folded; expanded one-sided states keep the native fill |
| DIFF-12 | Collapse All on a one-sided module and a shared module | both module headers stay visible, children hide, and the one-sided fold is not undone by the other pane |

## ENG — engine process

Covered: handshake, path per platform, missing binary, protocol mismatch, doc round
trip, row parity, edit fast path, supervision.

| ID | Case | Expected |
|---|---|---|
| ENG-01 | engine killed mid-session | one warning, restart with bounded backoff, documents resynced; `cancel` is still unsupported |
| ENG-02 | oversized frame and malformed header | protocol error, process exits 1, host reports it |
| ENG-03 | panic inside an operation | error reply, process survives, next call works |
| ENG-04 | `doc.rows` chunk boundaries at 4,000 rows | client reassembles in order, no duplicate row |
| ENG-05 | plan refusals | byte-identical strings to the TypeScript plan |
| ENG-06 | `doc.update` fast path vs full path | same rows and bytes |
| ENG-07 | engine RSS on the 20 MiB document | under the recorded ceiling |
| ENG-08 | two panels, two documents | handles isolated; closing one leaves the other |

## MERGE — two-way copy merge in the diff view

Shipped in `0.10.0`. The panel's Merge toggle turns the comparison into a two-way merge:
the built-in hover gutter copies a hunk to the other side as one undoable edit. See
[MERGE.md](../user/MERGE.md).

| ID | Case | Expected |
|---|---|---|
| MERGE-01 | toggle off | no visible gutter items; the `.gutter` and sash stay mounted, hidden items keep their layout, and no copy is possible |
| MERGE-02 | copy left→right on a changed parameter | the right value becomes the left one, one undo restores |
| MERGE-03 | copy right→left | mirrored, same bytes |
| MERGE-04 | copy a container | the whole subtree replaces the target, target-only children removed |
| MERGE-05 | one-sided hunk | only the meaningful direction is offered; copying it deletes the element from the other side, one undo |
| MERGE-06 | copy into a missing parent | the ancestor chain is created; unrelated source siblings are not imported |
| MERGE-07 | copy into a missing module | refused with a message, no mutation |
| MERGE-08 | module row copy | allowed without a name collision; refused with one |
| MERGE-09 | copy message while Merge is off | the host refuses it; nothing changes |
| MERGE-10 | Swap, then copy | the gutter action copies from the displayed pane, not the stored side |
| MERGE-11 | patch after a copy | panel equals a full rebuild; the answer carries the changed rows plus a range shift |
| MERGE-12 | fallback cases | `top-level-order`, `module-row`, `outside-elements`, `no-baseline`, `stale-baseline`, `parent-created`, `ancestor-changed` rebuild with a notice, never a wrong row |
| MERGE-13 | stale bytes | Reload/Cancel modal; Cancel changes nothing |
| MERGE-14 | edited pane label | `•` while dirty, cleared on save |
| MERGE-15 | 20 MiB pair | row visible < 100 ms (median), no copy > 250 ms, 10 copies / 10 s |
| MERGE-16 | copied rows before save | the target rows carry the margin marker in the diff and in the ECUC editor; the source side stays clean |
| MERGE-17 | save after a copy | every copied marker clears after the save is acknowledged; a failed save keeps them |
| MERGE-18 | undo or type over a copied row | that row's marker clears; other unsaved copied rows keep theirs |
| MERGE-19 | copy patch on the page | the patch is a line-level model edit; scroll, folds, selection and the sash ratio survive |
| MERGE-20 | copy plan latency | 1/10/100-row plans stay under the 100 ms budget; the page patch stays under 50 ms (`npm run benchmark copy`) |

## PKG — packaging and activation

Covered: manifest, activation, engine binary path, VSIX engine verification.

| ID | Case | Expected |
|---|---|---|
| PKG-01 | VSIX without `dist/engine` | activation error naming the path |
| PKG-02 | VSIX contains every platform's engine | verify step passes for all four targets |
| PKG-03 | no `dist/native` artifact remains | absent from the VSIX |

## MONACO — editor and diff surface

| ID | Case | Expected |
|---|---|---|
| MON-01 | `buildSyntheticDocument` from the row store | text, row lines, field spans and folding ranges match the Current Document; parameter values and container short names are the editable spans |
| MON-02 | `buildDiffSyntheticDocuments` from a `DiffDocument` | each side keeps its own line count and keys; a one-sided module is absent from the other model and uses native diagonal fill |
| MON-03 | editor and diff shells | the CSP allows the Monaco worker, injected styles and packaged font; the worker URI meta is present; the script nonce is unchanged |
| MON-04 | `ux-review` Preview mode (`scripts/preview/shotWebview.mjs`) | all seeded states capture without a geometry violation; the built-in gutter, folding and sash probes pass |

## PERF — benchmarks

Covered: scan/rows/diff/index/validation/rename/edit-latency.

| ID | Case | Expected |
|---|---|---|
| PERF-01 | 20 MiB edit: plan + update | plan < 5 ms, update < 100 ms, push < 4 KiB |
| PERF-02 | 20 MiB merge plan + compose | under the merge ceiling, no quadratic pass |
| PERF-03 | repeated edits (100) | no retained growth beyond the ceiling |
| PERF-04 | benchmark on a missing engine | reports `skipped`, exit 0 |
| PERF-05 | 26 MiB pair: `diffBenchmark` | engine and host numbers recorded; engine stays within 2x the host builder |
| PERF-06 | 26 MiB copy: `diff.patch` | payload under 1% of the document; latency recorded (411 ms today, gate 50 ms) |
| PERF-08 | 25.9 MiB per side: `ecucLargeFile` | records `rssMiB`/`heapUsedMiB`; today 492 MiB RSS and 73,884 rows per side in plain Node |
| PERF-09 | real provider and engine open at 20/50 MiB, plus synthetic 100/200 MiB | opt-in `ARXML_SCOPE_CAPACITY=1 ARXML_SCOPE_CAPACITY_MIB=<n> ... --fgrep CAPACITY-MEASURE`; prints rows, first paint, row-settle time, one edit round trip, host RSS and engine memory |

The ECUC editor has no size warning or cap; the diff keeps its own per-side
`diffDecisionFor` warning and always accepts `Open Anyway`.
`npm run benchmark ecucLargeFile` still measures the 25.9 MiB-per-side core path
at 492 MiB RSS in plain Node (56 MiB baseline). The opt-in extension-host
`CAPACITY-MEASURE` probe measures the real provider with the real engine at the
configured size; record its line in `docs/contributor/BENCHMARKS.md`. Indexing
keeps `arxmlScope.index.maxFileSizeMB` and validation keeps its own settings;
neither is affected by the open warning.

## X — cross-cutting

| ID | Case | Expected |
|---|---|---|
| X-01 | every host→page message with an unknown type | ignored, no throw |
| X-02 | every message field of the wrong type | dropped or refused, never applied |
| X-03 | a11y: roles, labels, live regions on every surface | unchanged by new UI |
| X-04 | theme: no colour literals outside the documented set | `npm run design:lint` and the colour tests |
| X-05 | read-only surfaces (diff with Merge off, preview) | never write a file; hash sources before/after |

## Fixtures and determinism

- Prefer fixtures under `src/test/fixtures/**`; generate only what would be large
  (benchmarks) or combinatorial (merge scenarios).
- A test must not write a committed fixture: hash the directory before/after when the
  test writes at all.
- Time, locale and map iteration order never decide an assertion; sort before comparing.
- A performance test asserts a ceiling with a wide margin and records the number it saw.

## Known gaps (tracked, not silently accepted)

1. Engine restart/backoff is implemented and covered by the supervision tests; `cancel`
   (ENG-01) is still unsupported, and the full crash matrix stays a manual check.
2. Merge pairing depends on the TypeScript semantic matcher; a rename it cannot pair is
   an add/add conflict, and the plan says so.
3. The private 20 MiB sample stays local (`ARXML_SCOPE_SAMPLE`); CI uses the synthetic
   fixture.
4. No fuzzing yet: the scanner and parser would benefit from a corpus-based random
   input test.
5. A condition symbol with several same-tail candidates resolves to missing and lists
   the symbol once; the candidate paths are not surfaced (COND-03).
6. `parseConditionEntries` still drops entries past 200 silently for stored data; the
   panel now refuses a 201st row with a cap message (COND-04).
7. `diff.patch` latency is 411 ms against the 50 ms gate; the PERF-06 test records the
   number and the gate stays open (subtree-local rebuild).
8. `PERF-01`'s 5/100 ms ceilings are measured by `npm run benchmark engineEdit`, not
   asserted in the suite; the test documents the gate.
9. `ENG-07` has no engine-RSS measurement: the client exposes no pid and the benchmark
   records the host's retained heap only.
10. `MERGE-12` lists seven fallback codes; `ancestor-changed` is defensive and no copy
    edit reaches it. The suite pins the list and exercises the other six.
11. Disabling the index mid-build can briefly publish the in-flight snapshot before the
    queued enable rebuild; the settled state is asserted (INDEX-04).
12. The three-way merge was removed; DIFF-02 is re-scoped to the two-file pairing suite.
13. Ancestor synthesis has no end-to-end panel regression: `synthesizeInto` is a closure
    inside `DiffPanel.open`. MERGE-06 builds the wrap and insertion by hand, so the
    sibling-anchor bug would not have been caught there; the fix is covered by review only.
14. A copy's one-buffer-change/undo path and MERGE-15's engine patch are not exercised in
    `vscode-test` (no webview message bridge); the planner and page cover the span and the
    message shape.
15. The fuzz corpus (gap 4), `cancel` (ENG-01) and ENG-07 have no follow-up task: the
    programme's tasks are archived, so they live here with their reasons.

## REC — Editor runtime recovery, streaming, search and workspace scale

Added with the `12-16-editor-runtime-recovery` task tree. Each ID names the behaviour asserted by the linked test.

| ID | Case | Test |
|---|---|---|
| REC-01 | progress while mounting restarts the ready phase instead of warning | `src/test/extension/bootWatchdogPhases.test.ts` |
| REC-02 | a find without an open engine answers with a findResult error | `src/test/extension/ecucCustomEditor.test.ts` |
| REC-03 | a find refused by a disposed panel resolves without an unhandled rejection | `src/test/extension/ecucCustomEditor.test.ts` |
| REC-04 | find answers are cached by revision and query until the document changes | `src/test/extension/ecucCustomEditor.test.ts` |
| REC-05 | find answers while rows stream are partial and never cached as final | `src/test/extension/ecucCustomEditor.test.ts` |
| REC-06 | disposing the panel during an in-flight engine open closes the produced document once | `src/test/extension/ecucCustomEditor.test.ts` |
| REC-07 | disposing the document releases its engine document and leaves no duplicate close | `src/test/extension/ecucCustomEditor.test.ts` |
| REC-08 | disposing the panel releases the engine id and a reopen gets a fresh id | `src/test/extension/ecucCustomEditor.test.ts` |
| REC-09 | opening a document restarts a failed engine once and retries | `src/test/extension/ecucCustomEditor.test.ts` |
| REC-10 | the panel Reload action restarts a failed engine before reopening | `src/test/extension/ecucCustomEditor.test.ts` |
| REC-11 | an index notify refreshes only changed selected details and repaints no rows | `src/test/extension/ecucCustomEditor.test.ts` |
| REC-12 | an interactive request overtakes queued background index frames | `src/test/extension/engine.test.ts` |
| REC-13 | requestStream delivers each chunk to the callback before the reply finishes | `src/test/extension/engineProcessMachine.test.ts` |
| REC-14 | a throwing chunk callback rejects its request and lets the queue continue | `src/test/extension/engineProcessMachine.test.ts` |
| REC-15 | closing a document deletes its host id before the close frame and ignores unknown ids | `src/test/extension/engineSupervisor.test.ts` |
| REC-16 | a process failure while replaying an open quarantines the replayed document | `src/test/extension/engineSupervisor.test.ts` |
| REC-17 | documentRows forwards each chunk and returns the flattened rows | `src/test/extension/engineSupervisor.test.ts` |
| REC-18 | an index change does not re-push the open document | `src/test/extension/indexDefinitions.test.ts` |
| REC-19 | restored projections replay through upsert without reading text | `src/test/extension/indexEngineWorkspace.test.ts` |
| REC-20 | queued demand index work and doc.open frames precede the background backlog | `src/test/extension/indexEngineWorkspace.test.ts` |
| REC-21 | a key that arrives mid-build is read once during drain | `src/test/extension/indexService.test.ts` |
| REC-22 | editing one file of many re-reads only that file and matches a clean build | `src/test/extension/indexService.test.ts` |
| REC-23 | windowed load covers every window and resets only the first | `src/test/extension/indexService.test.ts` |
| REC-24 | a superseding build resumes without rereading completed windows | `src/test/extension/indexService.test.ts` |
| REC-25 | cache restore reads zero unchanged files and only changed ones after restart | `src/test/extension/indexService.test.ts` |
| REC-26 | prioritize marks the opened file and its directory siblings, not unrelated files | `src/test/extension/indexService.test.ts` |
| REC-27 | demand cap keeps the opened directory only and reports truncation | `src/test/extension/indexService.test.ts` |
| REC-28 | demand-first rebuild batches put demand files first and match a clean build | `src/test/extension/indexService.test.ts` |
| REC-29 | a preempted rebuild never reports a file indexed without its projection | `src/test/extension/indexService.test.ts` |
| REC-30 | a demand re-read supersedes the cached projection before the next lookup | `src/test/extension/indexService.test.ts` |
| REC-31 | 100 MB workspace index load uses chunked upload and answers a projection | `src/test/extension/largeDocumentProof.test.ts` |
| REC-32 | closing during boot then opening another fixture leaves the engine usable | `src/test/extension/openCloseReopen.test.ts` |
| REC-33 | small fixtures, budget and oversized buckets match | `src/test/parity/diffParity.test.ts` |
| REC-34 | 100 MB fixture matches | `src/test/parity/diffParity.test.ts` |
| REC-35 | a dropped host answer reaches the deadline and the same query posts again | `src/test/webview/findRequestLifecycle.test.ts` |
| REC-36 | a host answer settles once, caches the outcome and ignores a late duplicate | `src/test/webview/findRequestLifecycle.test.ts` |
| REC-37 | a cached match answer avoids a repeat request until invalidation | `src/test/webview/findRequestLifecycle.test.ts` |
| REC-38 | invalidation clears every pending timer | `src/test/webview/findRequestLifecycle.test.ts` |
| REC-39 | 20 consecutive queries each end in matches or a definitive zero | `src/test/webview/findRequestLifecycle.test.ts` |
| REC-40 | a stale answer is dropped and the revealed query asks again at the current revision | `src/test/webview/findRequestLifecycle.test.ts` |
| REC-41 | a partial answer is replaced when the row stream completes | `src/test/webview/findRequestLifecycle.test.ts` |
| REC-42 | source contract: the editor page delegates find requests to the lifecycle | `src/test/webview/findRequestLifecycle.test.ts` |
| REC-43 | incremental prefix builds equal the all-at-once document across chunks | `src/test/webview/syntheticDocument.test.ts` |
| REC-44 | incremental prefix builds place the module gap when a later module streams | `src/test/webview/syntheticDocument.test.ts` |
