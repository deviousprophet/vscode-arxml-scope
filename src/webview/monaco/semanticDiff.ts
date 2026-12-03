import type { DiffRow } from '../../core/diff/diffModel';
import type { FoldingRange } from './synthetic';

export type SemanticDiffSide = 'left' | 'right';

export interface SemanticLineRange {
	side: SemanticDiffSide;
	startLine: number;
	endLine: number;
	className: 'arxml-sem-removed' | 'arxml-sem-added' | 'arxml-sem-context';
}

function sideForStatus(status: DiffRow['status']): SemanticDiffSide | undefined {
	if (status === 'removed') {
		return 'left';
	}
	if (status === 'added') {
		return 'right';
	}
	return undefined;
}

function blockEnd(line: number, foldingRanges: readonly FoldingRange[]): number {
	return foldingRanges.find((range) => range.startLine === line)?.endLine ?? line;
}

function unchangedRange(side: SemanticDiffSide, row: DiffRow, line: number): SemanticLineRange | undefined {
	if (row.left === undefined || row.right === undefined) {
		return undefined;
	}
	return { side, startLine: line, endLine: line, className: 'arxml-sem-context' };
}

function classNameForStatus(status: DiffRow['status']): 'arxml-sem-removed' | 'arxml-sem-added' {
	return status === 'removed' ? 'arxml-sem-removed' : 'arxml-sem-added';
}

function rangeFor(side: SemanticDiffSide, row: DiffRow, line: number, foldingRanges: readonly FoldingRange[]): SemanticLineRange | undefined {
	if (row.status === 'unchanged') {
		return unchangedRange(side, row, line);
	}
	if (sideForStatus(row.status) !== side) {
		return undefined;
	}
	return { side, startLine: line, endLine: blockEnd(line, foldingRanges), className: classNameForStatus(row.status) };
}

/**
 * The semantic paint ranges for one pane:
 *
 * - a removed subtree belongs to the left pane, an added one to the right;
 * - an unchanged paired row is context and must not keep Monaco's line-diff tint;
 * - a container's range ends at its closing brace (the synthetic folding range).
 */
export function semanticLineRanges(
	side: SemanticDiffSide,
	rows: readonly DiffRow[],
	rowLine: ReadonlyMap<string, number>,
	foldingRanges: readonly FoldingRange[]
): SemanticLineRange[] {
	const ranges: SemanticLineRange[] = [];
	for (const row of rows) {
		const line = rowLine.get(row.key);
		if (line === undefined) {
			continue;
		}
		const range = rangeFor(side, row, line, foldingRanges);
		if (range !== undefined) {
			ranges.push(range);
		}
	}
	return ranges;
}
