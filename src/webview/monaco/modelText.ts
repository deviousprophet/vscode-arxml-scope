import { minimalLineEdit, type LineEdit } from '../../core/diff/minimalEdit';

/** The slice of a Monaco model needed to write a synthetic document. */
export interface ModelTextTarget {
	getValue(): string;
	replaceLines(edit: LineEdit): void;
}

/**
 * Write `text` with the narrowest whole-line edit and report whether anything changed.
 *
 * Callers must never fall back to replacing the whole model: `setValue` drops Monaco's
 * fold regions along with the cursor. A line edit keeps every fold outside the changed
 * rows, and Monaco shifts the folds that straddle them.
 */
export function patchModelText(model: ModelTextTarget, text: string): boolean {
	const current = model.getValue();
	if (current === text) {
		return false;
	}
	const edit = minimalLineEdit(current, text);
	if (edit === undefined) {
		return false;
	}
	model.replaceLines(edit);
	return true;
}

/** The slice of a Monaco model needed to append new tail lines. */
export interface ModelLineAppendTarget {
	getLineCount(): number;
	getLineMaxColumn(lineNumber: number): number;
	insertText(lineNumber: number, column: number, text: string): void;
}

/**
 * Append synthetic lines after the current content using one tail insertion.
 * Keeps the model's trailing-newline convention and leaves every existing line
 * (and Monaco's cursor/folds above the tail) untouched.
 */
export function appendModelLines(target: ModelLineAppendTarget, texts: readonly string[]): boolean {
	if (texts.length === 0) {
		return false;
	}
	const lastLine = target.getLineCount();
	const lastColumn = target.getLineMaxColumn(lastLine);
	const emptyLastLine = lastColumn === 1;
	target.insertText(
		lastLine,
		lastColumn,
		`${emptyLastLine ? '' : '\n'}${texts.join('\n')}\n`
	);
	return true;
}
