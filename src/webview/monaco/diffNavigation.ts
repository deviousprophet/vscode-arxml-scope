/**
 * Pure change-navigation arithmetic for the semantic diff.
 *
 * Monaco owns the change list; this module only decides which change is next
 * and which line each pane should reveal. Keeping it free of Monaco imports
 * makes the navigation order unit-testable in the extension host.
 */

export interface DiffNavigationChange {
	originalStartLineNumber: number;
	modifiedStartLineNumber: number;
}

/** The line shown in the modified pane for a change under the current swap state. */
export function displayedChangeLine(change: DiffNavigationChange, swapped: boolean): number {
	const primary = swapped ? change.originalStartLineNumber : change.modifiedStartLineNumber;
	const fallback = swapped ? change.modifiedStartLineNumber : change.originalStartLineNumber;
	return primary || fallback;
}

/** The line in the original pane for the same change. */
export function originalChangeLine(change: DiffNavigationChange, swapped: boolean): number {
	const primary = swapped ? change.modifiedStartLineNumber : change.originalStartLineNumber;
	const fallback = swapped ? change.originalStartLineNumber : change.modifiedStartLineNumber;
	return primary || fallback;
}

/** The first change strictly after `currentLine`, wrapped to the first. */
export function nextChangeLineIndex(lines: readonly number[], currentLine: number): number {
	const at = lines.findIndex((line) => line > currentLine);
	return at >= 0 ? at : 0;
}

/** The last change strictly before `currentLine`, wrapped to the last. */
export function previousChangeLineIndex(lines: readonly number[], currentLine: number): number {
	for (let at = lines.length - 1; at >= 0; at -= 1) {
		if (lines[at] < currentLine) {
			return at;
		}
	}
	return lines.length - 1;
}

/** The adjacent change index, or -1 when there are no changes. */
export function adjacentChangeLineIndex(
	lines: readonly number[],
	currentLine: number,
	direction: 1 | -1
): number {
	if (lines.length === 0) {
		return -1;
	}
	return direction > 0 ? nextChangeLineIndex(lines, currentLine) : previousChangeLineIndex(lines, currentLine);
}

/** A Monaco line change, including empty ranges for additions/deletions. */
export interface DiffLineChange {
	originalStartLineNumber: number;
	originalEndLineNumber: number;
	modifiedStartLineNumber: number;
	modifiedEndLineNumber: number;
}

/** Inclusive 1-based model line span. */
export interface LineSpan {
	startLine: number;
	endLine: number;
}

export type DiffSideName = 'original' | 'modified';

interface UnchangedGap {
	originalStart: number;
	modifiedStart: number;
	length: number;
}

function changeSpan(
	startLineNumber: number,
	endLineNumber: number
): { start: number; endExclusive: number } {
	// Empty ranges are reported as `startLineNumber - 1` with end 0.
	if (endLineNumber === 0) {
		return { start: startLineNumber + 1, endExclusive: startLineNumber + 1 };
	}
	return { start: startLineNumber, endExclusive: endLineNumber + 1 };
}

function inverseUnchangedGaps(
	changes: readonly DiffLineChange[],
	originalLineCount: number,
	modifiedLineCount: number
): UnchangedGap[] {
	const gaps: UnchangedGap[] = [];
	let originalLine = 1;
	let modifiedLine = 1;
	const pushGap = (originalStart: number, modifiedStart: number): void => {
		const length = Math.min(
			originalLineCount - originalStart + 1,
			modifiedLineCount - modifiedStart + 1
		);
		if (length > 0) {
			gaps.push({ originalStart, modifiedStart, length });
		}
	};
	for (const change of changes) {
		const original = changeSpan(change.originalStartLineNumber, change.originalEndLineNumber);
		const modified = changeSpan(change.modifiedStartLineNumber, change.modifiedEndLineNumber);
		const length = Math.min(original.start - originalLine, modified.start - modifiedLine);
		if (length > 0) {
			gaps.push({ originalStart: originalLine, modifiedStart: modifiedLine, length });
		}
		originalLine = Math.max(originalLine, original.endExclusive);
		modifiedLine = Math.max(modifiedLine, modified.endExclusive);
	}
	pushGap(originalLine, modifiedLine);
	return gaps;
}

/**
 * The unchanged regions Monaco hides when Show diff is enabled with the given
 * thresholds. Mirrors `UnchangedRegion.fromDiffs` in the pinned Monaco diff
 * editor; a single region covering the whole document is ignored by Monaco and
 * therefore omitted here.
 */
export function collapsedUnchangedRanges(
	changes: readonly DiffLineChange[],
	originalLineCount: number,
	modifiedLineCount: number,
	minimumLineCount: number,
	contextLineCount: number
): { original: LineSpan[]; modified: LineSpan[] } {
	const original: LineSpan[] = [];
	const modified: LineSpan[] = [];
	const push = (originalStart: number, modifiedStart: number, length: number): void => {
		if (length <= 0) {
			return;
		}
		original.push({
			startLine: originalStart,
			endLine: originalStart + length - 1
		});
		modified.push({
			startLine: modifiedStart,
			endLine: modifiedStart + length - 1
		});
	};
	for (const gap of inverseUnchangedGaps(changes, originalLineCount, modifiedLineCount)) {
		const { originalStart, modifiedStart, length } = gap;
		const atStart = originalStart === 1 && modifiedStart === 1;
		const atEnd =
			originalStart + length === originalLineCount + 1 &&
			modifiedStart + length === modifiedLineCount + 1;
		if (atStart && atEnd) {
			continue;
		}
		if ((atStart || atEnd) && length >= minimumLineCount + contextLineCount) {
			if (atStart) {
				push(originalStart, modifiedStart, length - contextLineCount);
			} else {
				push(
					originalStart + contextLineCount,
					modifiedStart + contextLineCount,
					length - contextLineCount
				);
			}
		} else if (length >= minimumLineCount + contextLineCount * 2) {
			push(
				originalStart + contextLineCount,
				modifiedStart + contextLineCount,
				length - contextLineCount * 2
			);
		}
	}
	return { original, modified };
}

/** Whether an inclusive line span intersects any hidden span. */
export function overlapsLineSpan(
	spans: readonly LineSpan[],
	startLine: number,
	endLine: number
): boolean {
	const from = Math.min(startLine, endLine);
	const to = Math.max(startLine, endLine);
	return spans.some((span) => from <= span.endLine && to >= span.startLine);
}

function isHidden(spans: readonly LineSpan[], line: number): boolean {
	return spans.some((span) => line >= span.startLine && line <= span.endLine);
}

function firstVisibleLine(lineCount: number, hidden: readonly LineSpan[]): number {
	let line = 1;
	for (const span of hidden) {
		if (line < span.startLine) {
			return line;
		}
		if (line <= span.endLine) {
			line = span.endLine + 1;
		}
	}
	return line <= lineCount ? line : 1;
}

/**
 * The line to place the cursor on when Show diff hides the current selection:
 * the first visible change line on that pane, falling back to the first
 * visible model line.
 */
export function firstVisibleChangeLine(
	changes: readonly DiffLineChange[],
	side: DiffSideName,
	lineCount: number,
	hidden: readonly LineSpan[]
): number {
	if (lineCount <= 0) {
		return 1;
	}
	for (const change of changes) {
		const startLine =
			side === 'original' ? change.originalStartLineNumber : change.modifiedStartLineNumber;
		const endLine =
			side === 'original' ? change.originalEndLineNumber : change.modifiedEndLineNumber;
		const raw = endLine === 0 ? startLine + 1 : startLine;
		const candidate = Math.min(Math.max(raw, 1), lineCount);
		if (!isHidden(hidden, candidate)) {
			return candidate;
		}
	}
	return firstVisibleLine(lineCount, hidden);
}

export interface DiffSelectionPane {
	lineCount: number;
	selection: { startLineNumber: number; endLineNumber: number } | null;
}

export interface HiddenSelectionMoves {
	original: number | undefined;
	modified: number | undefined;
}

export type HiddenSelectionPlan =
	| { pending: true; moves: undefined }
	| { pending: false; moves: HiddenSelectionMoves };

/**
 * Decides where Show diff moves each pane's selection after hiding unchanged
 * regions. `null` line changes mean Monaco has not computed the diff yet, so
 * the caller must wait instead of collapsing around a still-hidden cursor.
 */
export function planHiddenSelectionMoves(
	changes: readonly DiffLineChange[] | null,
	original: DiffSelectionPane,
	modified: DiffSelectionPane,
	minimumLineCount: number,
	contextLineCount: number
): HiddenSelectionPlan {
	if (changes === null) {
		return { pending: true, moves: undefined };
	}
	const hidden = collapsedUnchangedRanges(
		changes,
		original.lineCount,
		modified.lineCount,
		minimumLineCount,
		contextLineCount
	);
	const target = (
		side: DiffSideName,
		pane: DiffSelectionPane,
		spans: readonly LineSpan[]
	): number | undefined => {
		if (pane.selection === null || pane.lineCount <= 0) {
			return undefined;
		}
		if (!overlapsLineSpan(spans, pane.selection.startLineNumber, pane.selection.endLineNumber)) {
			return undefined;
		}
		return firstVisibleChangeLine(changes, side, pane.lineCount, spans);
	};
	return {
		pending: false,
		moves: {
			original: target('original', original, hidden.original),
			modified: target('modified', modified, hidden.modified)
		}
	};
}
