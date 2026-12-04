/**
 * Test harness for the ECUC custom editor. It opens a real `EcucDocument` from the
 * scratch file and exposes the small `TextDocument`-shaped surface the existing
 * assertions use (`getText`, `isDirty`, `version`, `save`, `revert`, `undo`,
 * `redo`). Production never sees this wrapper.
 */
import * as vscode from 'vscode';

import { EcucCustomEditorProvider } from '../../host/ecucCustomEditorProvider';
import { EcucDocument } from '../../host/ecucDocument';
import { resolveEdit, type ApplyResult, type EcucEditRecord } from '../../host/ecucEdit';
import { planStructureEdit, type StructureEditRecord } from '../../host/ecucStructureEdit';
import { LineIndex } from '../../core/text/offsets';

type EditEvent = vscode.CustomDocumentEditEvent<EcucDocument>;

/** UTF-16 offset of a line/character position, clamped into the text. */
function offsetAt(text: string, position: vscode.Position): number {
	const starts = new LineIndex(text).starts;
	const line = Math.max(0, Math.min(position.line, starts.length - 1));
	const lineStart = starts[line];
	const next = starts[line + 1] ?? text.length;
	return Math.min(lineStart + Math.max(0, position.character), lineContentEnd(text, lineStart, next));
}

function lineContentEnd(text: string, lineStart: number, next: number): number {
	if (next <= lineStart) {
		return next;
	}
	const last = text.charCodeAt(next - 1);
	if (last === 10) {
		return dropCrlfTail(text, lineStart, next - 1);
	}
	return last === 13 ? next - 1 : next;
}

function dropCrlfTail(text: string, lineStart: number, end: number): number {
	return end > lineStart && text.charCodeAt(end - 1) === 13 ? end - 1 : end;
}

export class EditorDocument {
	private provider: EcucCustomEditorProvider | undefined;
	private readonly undoStack: EditEvent[] = [];
	private readonly redoStack: EditEvent[] = [];
	private attached = false;

	constructor(readonly ecuc: EcucDocument) {}

	get uri(): vscode.Uri {
		return this.ecuc.uri;
	}

	get isDirty(): boolean {
		return this.ecuc.dirty;
	}

	get version(): number {
		return this.ecuc.version;
	}

	/** The buffer text, or one host range of it. */
	getText(range?: vscode.Range): string {
		if (range === undefined) {
			return this.ecuc.text;
		}
		return this.ecuc.text.slice(this.offsetAt(range.start), this.offsetAt(range.end));
	}

	positionAt(offset: number): vscode.Position {
		const position = new LineIndex(this.ecuc.text).positionAt(offset);
		return new vscode.Position(position.line, position.character);
	}

	offsetAt(position: vscode.Position): number {
		return offsetAt(this.ecuc.text, position);
	}

	/** Applies one prepared record to the buffer, with the same refusals as the editor. */
	applyRecord(record: EcucEditRecord): ApplyResult {
		const resolved = resolveEdit(this.ecuc.text, record);
		if (!resolved.ok) {
			return resolved;
		}
		this.ecuc.applyEdits([
			{ start: resolved.range.start, end: resolved.range.end, text: resolved.newText }
		]);
		return { ok: true };
	}

	/** Replaces a byte span directly, for tests that simulate a competing writer. */
	replaceRange(start: number, end: number, text: string): void {
		this.ecuc.applyEdits([{ start, end, text }]);
	}

	/** Plans and applies one structural record; the inverse is one undo step. */
	applyPlan(
		record: StructureEditRecord
	): { ok: true; inverse: Array<{ start: number; end: number; text: string }> } | { ok: false; reason: string } {
		const plan = planStructureEdit(this.ecuc.text, record);
		if (!plan.ok) {
			return plan;
		}
		return { ok: true, inverse: this.ecuc.applyEdits([plan.edit]) };
	}

	/** Restores the inverse of an applied record. */
	undoPlan(inverse: readonly { start: number; end: number; text: string }[]): void {
		this.ecuc.applyEdits(inverse);
	}

	/** Mirrors the platform's edit-event stack, which is what VS Code's undo uses. */
	attach(provider: EcucCustomEditorProvider): void {
		if (this.attached) {
			return;
		}
		this.attached = true;
		this.provider = provider;
		provider.onDidChangeCustomDocument((event) => {
			if (!('undo' in event)) {
				return;
			}
			this.undoStack.push(event);
			this.redoStack.length = 0;
		});
	}

	async save(): Promise<void> {
		await this.requireProvider().saveCustomDocument(this.ecuc, token());
	}

	async revert(): Promise<void> {
		await this.requireProvider().revertCustomDocument(this.ecuc, token());
		this.undoStack.length = 0;
		this.redoStack.length = 0;
	}

	async undo(): Promise<void> {
		const event = this.undoStack.pop();
		if (event === undefined) {
			return;
		}
		this.redoStack.push(event);
		await event.undo!();
	}

	async redo(): Promise<void> {
		const event = this.redoStack.pop();
		if (event === undefined) {
			return;
		}
		this.undoStack.push(event);
		await event.redo!();
	}

	private requireProvider(): EcucCustomEditorProvider {
		if (this.provider === undefined) {
			throw new Error('the test document is not attached to a provider');
		}
		return this.provider;
	}
}

function token(): vscode.CancellationToken {
	return new vscode.CancellationTokenSource().token;
}

/** Opens the file as the custom editor's buffer. */
export async function openDocument(uri: vscode.Uri): Promise<EditorDocument> {
	return new EditorDocument(await EcucDocument.open(uri, undefined, token()));
}

/** Opens the file and resolves one panel for it. */
export async function openEditor(
	provider: EcucCustomEditorProvider,
	uri: vscode.Uri,
	panel: vscode.WebviewPanel
): Promise<EditorDocument> {
	const document = await openDocument(uri);
	document.attach(provider);
	provider.resolveCustomEditor(document.ecuc, panel, token());
	return document;
}
