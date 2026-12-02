/**
 * Invalid drafts live in `invalidEdits` and never reach the host. They are still
 * part of the local Monaco stack, so undo/redo must consume the shortcut instead
 * of issuing a document history command that has nothing to undo.
 */
export function shouldUseLocalUndo(pending: number, invalid: number): boolean {
	return pending > 0 || invalid > 0;
}

export function shouldUseLocalRedo(invalid: number, localUndoActive: boolean): boolean {
	return invalid > 0 || localUndoActive;
}
