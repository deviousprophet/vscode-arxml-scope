import * as assert from 'assert';

import {
	adjacentChangeLineIndex,
	collapsedUnchangedRanges,
	displayedChangeLine,
	firstVisibleChangeLine,
	planHiddenSelectionMoves,
	nextChangeLineIndex,
	originalChangeLine,
	overlapsLineSpan,
	previousChangeLineIndex,
	type DiffLineChange,
	type DiffNavigationChange
} from '../../webview/monaco/diffNavigation';

const LINES = [7, 10, 14, 25];
const CHANGE: DiffNavigationChange = { originalStartLineNumber: 13, modifiedStartLineNumber: 5 };

suite('diff navigation', () => {
	test('Next moves strictly forward and wraps', () => {
		assert.strictEqual(nextChangeLineIndex(LINES, 0), 0);
		assert.strictEqual(nextChangeLineIndex(LINES, 7), 1);
		assert.strictEqual(nextChangeLineIndex(LINES, 10), 2);
		assert.strictEqual(nextChangeLineIndex(LINES, 25), 0);
	});

	test('Prev moves strictly backward and wraps', () => {
		assert.strictEqual(previousChangeLineIndex(LINES, 0), 3);
		assert.strictEqual(previousChangeLineIndex(LINES, 7), 3);
		assert.strictEqual(previousChangeLineIndex(LINES, 10), 0);
		assert.strictEqual(previousChangeLineIndex(LINES, 25), 2);
	});

	test('the adjacent selector handles one change and an empty list', () => {
		assert.strictEqual(adjacentChangeLineIndex([4], 4, 1), 0);
		assert.strictEqual(adjacentChangeLineIndex([4], 4, -1), 0);
		assert.strictEqual(adjacentChangeLineIndex([], 4, 1), -1);
	});

	test('swap changes which line each pane reveals', () => {
		assert.strictEqual(displayedChangeLine(CHANGE, false), 5);
		assert.strictEqual(originalChangeLine(CHANGE, false), 13);
		assert.strictEqual(displayedChangeLine(CHANGE, true), 13);
		assert.strictEqual(originalChangeLine(CHANGE, true), 5);
	});

	test('a pure insertion or deletion falls back to the other side', () => {
		assert.strictEqual(displayedChangeLine({ originalStartLineNumber: 0, modifiedStartLineNumber: 8 }, false), 8);
		assert.strictEqual(displayedChangeLine({ originalStartLineNumber: 8, modifiedStartLineNumber: 0 }, false), 8);
		assert.strictEqual(displayedChangeLine({ originalStartLineNumber: 8, modifiedStartLineNumber: 0 }, true), 8);
	});

	test('collapsed unchanged ranges mirror Monaco context and minimum thresholds', () => {
		const change: DiffLineChange = {
			originalStartLineNumber: 12,
			originalEndLineNumber: 12,
			modifiedStartLineNumber: 12,
			modifiedEndLineNumber: 12
		};
		const hidden = collapsedUnchangedRanges([change], 30, 30, 3, 5);
		assert.deepStrictEqual(hidden.original, [
			{ startLine: 1, endLine: 6 },
			{ startLine: 18, endLine: 30 }
		]);
		assert.deepStrictEqual(hidden.modified, hidden.original);
	});

	test('short unchanged gaps and identical documents stay visible', () => {
		const lead: DiffLineChange = {
			originalStartLineNumber: 8,
			originalEndLineNumber: 8,
			modifiedStartLineNumber: 8,
			modifiedEndLineNumber: 8
		};
		// A 7-line leading gap stays visible; 8 is the 3 + 5 threshold.
		assert.deepStrictEqual(collapsedUnchangedRanges([lead], 8, 8, 3, 5), {
			original: [],
			modified: []
		});
		const shortMiddle: DiffLineChange[] = [
			{ originalStartLineNumber: 1, originalEndLineNumber: 1, modifiedStartLineNumber: 1, modifiedEndLineNumber: 1 },
			{ originalStartLineNumber: 10, originalEndLineNumber: 10, modifiedStartLineNumber: 10, modifiedEndLineNumber: 10 }
		];
		// Middle gap lines 2..9 has length 8, below 3 + 2*5; trailing gap 11..12 is short.
		assert.deepStrictEqual(collapsedUnchangedRanges(shortMiddle, 12, 12, 3, 5), {
			original: [],
			modified: []
		});
		assert.deepStrictEqual(collapsedUnchangedRanges([], 40, 40, 3, 5), {
			original: [],
			modified: []
		});
	});

	test('selection overlap and visible change lines prefer a change line', () => {
		const hidden = [{ startLine: 5, endLine: 9 }];
		assert.strictEqual(overlapsLineSpan(hidden, 1, 4), false);
		assert.strictEqual(overlapsLineSpan(hidden, 9, 12), true);
		assert.strictEqual(overlapsLineSpan(hidden, 2, 20), true);
		const changes: DiffLineChange[] = [
			{
				originalStartLineNumber: 4,
				originalEndLineNumber: 0,
				modifiedStartLineNumber: 5,
				modifiedEndLineNumber: 7
			}
		];
		// Insertion after original line 4: both sides resolve to the change at line 5.
		const leadingHidden = [{ startLine: 1, endLine: 4 }];
		assert.strictEqual(firstVisibleChangeLine(changes, 'modified', 12, leadingHidden), 5);
		assert.strictEqual(firstVisibleChangeLine(changes, 'original', 12, leadingHidden), 5);
		// If the change candidate itself is hidden, fall back to the first visible line.
		assert.strictEqual(firstVisibleChangeLine(changes, 'modified', 12, hidden), 1);
		assert.strictEqual(firstVisibleChangeLine(changes, 'original', 12, hidden), 1);
	});

	test('Show diff waits for line changes instead of collapsing around a hidden cursor', () => {
		const pane = { lineCount: 67, selection: { startLineNumber: 40, endLineNumber: 40 } };
		assert.deepStrictEqual(planHiddenSelectionMoves(null, pane, pane, 3, 5), {
			pending: true,
			moves: undefined
		});
	});

	test('Show diff selection plan normalizes either pane and follows independent line counts', () => {
		const changes: DiffLineChange[] = [
			{
				originalStartLineNumber: 7,
				originalEndLineNumber: 7,
				modifiedStartLineNumber: 7,
				modifiedEndLineNumber: 7
			},
			{
				originalStartLineNumber: 25,
				originalEndLineNumber: 0,
				modifiedStartLineNumber: 25,
				modifiedEndLineNumber: 25
			}
		];
		const pane = (lineCount: number, selectionLine: number | null) => ({
			lineCount,
			selection:
				selectionLine === null
					? null
					: { startLineNumber: selectionLine, endLineNumber: selectionLine }
		});
		const originalHidden = pane(67, 40);
		const modifiedHidden = pane(70, 40);
		assert.deepStrictEqual(
			planHiddenSelectionMoves(changes, originalHidden, pane(70, 10), 3, 5),
			{ pending: false, moves: { original: 7, modified: undefined } }
		);
		assert.deepStrictEqual(
			planHiddenSelectionMoves(changes, pane(67, 10), modifiedHidden, 3, 5),
			{ pending: false, moves: { original: undefined, modified: 7 } }
		);
		assert.deepStrictEqual(
			planHiddenSelectionMoves(changes, originalHidden, modifiedHidden, 3, 5),
			{ pending: false, moves: { original: 7, modified: 7 } }
		);
		assert.deepStrictEqual(
			planHiddenSelectionMoves(changes, pane(67, null), pane(70, null), 3, 5),
			{ pending: false, moves: { original: undefined, modified: undefined } }
		);
		// A cursor already on visible content stays put.
		assert.deepStrictEqual(
			planHiddenSelectionMoves(changes, pane(67, 10), pane(70, 25), 3, 5),
			{ pending: false, moves: { original: undefined, modified: undefined } }
		);
	});
});
