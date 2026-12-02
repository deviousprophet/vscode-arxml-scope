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
