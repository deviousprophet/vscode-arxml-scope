/**
 * The editable buffer behind the ECUC custom editor.
 *
 * A `TextDocument` would tie the editor to VS Code's text model and force the
 * whole file through `openTextDocument`. The custom editor owns its text
 * instead: it is read and written with `workspace.fs`, keeps the encoding that
 * was detected on disk, and hands the provider offset-based edits.
 */

import * as vscode from 'vscode';
import { detectEncoding, type DetectedEncoding } from '../core/text/encoding';
import { LineIndex } from '../core/text/offsets';

/** One replacement in UTF-16 offsets into the text it is applied to. */
export interface EcucTextEdit {
	start: number;
	end: number;
	text: string;
}

/** The default when the file has no BOM and no XML declaration. */
const DEFAULT_ENCODING: DetectedEncoding = { label: 'utf-8', bomBytes: 0 };

/** The printable half of Windows-1252, for encoding the buffer back to bytes. */
const CP1252: readonly (readonly [character: number, byte: number])[] = [
	[0x20ac, 0x80],
	[0x201a, 0x82],
	[0x0192, 0x83],
	[0x201e, 0x84],
	[0x2026, 0x85],
	[0x2020, 0x86],
	[0x2021, 0x87],
	[0x02c6, 0x88],
	[0x2030, 0x89],
	[0x0160, 0x8a],
	[0x2039, 0x8b],
	[0x0152, 0x8c],
	[0x017d, 0x8e],
	[0x2018, 0x91],
	[0x2019, 0x92],
	[0x201c, 0x93],
	[0x201d, 0x94],
	[0x2022, 0x95],
	[0x2013, 0x96],
	[0x2014, 0x97],
	[0x02dc, 0x98],
	[0x2122, 0x99],
	[0x0161, 0x9a],
	[0x203a, 0x9b],
	[0x0153, 0x9c],
	[0x017e, 0x9e],
	[0x0178, 0x9f]
];
const CP1252_BYTES = new Map(CP1252);

/** Backup payload written while the buffer is dirty. */
interface EcucBackup {
	version: 1;
	encoding: DetectedEncoding;
	text: string;
}

export type EcucEndOfLine = '\n' | '\r\n' | '\r';

/** Decodes bytes that `detectEncoding` already labelled. */
function decode(bytes: Uint8Array, encoding: DetectedEncoding): string {
	return new TextDecoder(encoding.label).decode(bytes.subarray(encoding.bomBytes));
}

function detectEol(text: string): EcucEndOfLine {
	const crlf = text.indexOf('\r\n');
	const lf = text.indexOf('\n');
	const cr = text.indexOf('\r');
	if (crlf !== -1 && (lf === -1 || crlf <= lf + 1)) {
		return '\r\n';
	}
	if (lf !== -1) {
		return '\n';
	}
	return cr !== -1 ? '\r' : '\n';
}

/** Encodes the buffer with the original BOM, so an unchanged save is byte-identical. */
function encode(text: string, encoding: DetectedEncoding): Uint8Array {
	const body = encodeBody(text, encoding.label);
	const bytes = new Uint8Array(encoding.bomBytes + body.length);
	bytes.set(bomBytes(encoding), 0);
	bytes.set(body, encoding.bomBytes);
	return bytes;
}

function bomBytes(encoding: DetectedEncoding): Uint8Array {
	if (encoding.bomBytes === 3) {
		return new Uint8Array([0xef, 0xbb, 0xbf]);
	}
	if (encoding.bomBytes === 2) {
		return encoding.label === 'utf-16be'
			? new Uint8Array([0xfe, 0xff])
			: new Uint8Array([0xff, 0xfe]);
	}
	return new Uint8Array();
}

function encodeBody(text: string, label: string): Uint8Array {
	switch (label) {
		case 'utf-16le':
		case 'utf-16be':
			return encodeUtf16(text, label === 'utf-16be');
		case 'iso-8859-1':
		case 'windows-1252':
			return encodeSingleByte(text, (code) => CP1252_BYTES.get(code) ?? (code <= 0xff ? code : 0x3f));
		default:
			return new TextEncoder().encode(text);
	}
}

function encodeUtf16(text: string, bigEndian: boolean): Uint8Array {
	const bytes = new Uint8Array(text.length * 2);
	for (let at = 0; at < text.length; at++) {
		const code = text.charCodeAt(at);
		if (bigEndian) {
			bytes[at * 2] = code >>> 8;
			bytes[at * 2 + 1] = code & 0xff;
		} else {
			bytes[at * 2] = code & 0xff;
			bytes[at * 2 + 1] = code >>> 8;
		}
	}
	return bytes;
}

function encodeSingleByte(text: string, byteFor: (code: number) => number): Uint8Array {
	const bytes = new Uint8Array(text.length);
	for (let at = 0; at < text.length; at++) {
		bytes[at] = byteFor(text.charCodeAt(at));
	}
	return bytes;
}

function isDetectedEncoding(value: unknown): value is DetectedEncoding {
	if (typeof value !== 'object' || value === null) {
		return false;
	}
	const candidate = value as Partial<DetectedEncoding>;
	return typeof candidate.label === 'string' && typeof candidate.bomBytes === 'number';
}

function isBackup(value: unknown): value is EcucBackup {
	if (typeof value !== 'object' || value === null) {
		return false;
	}
	const candidate = value as Partial<EcucBackup>;
	return candidate.version === 1 && typeof candidate.text === 'string' && isDetectedEncoding(candidate.encoding);
}

export class EcucDocument implements vscode.CustomDocument {
	readonly uri: vscode.Uri;

	private _text: string;
	private _savedText: string;
	private _encoding: DetectedEncoding;
	private _eol: EcucEndOfLine;
	private _version: number;
	private _lineIndex: LineIndex;
	private _disposed = false;
	private readonly disposeEmitter = new vscode.EventEmitter<void>();

	private constructor(
		uri: vscode.Uri,
		text: string,
		savedText: string,
		encoding: DetectedEncoding,
		version: number
	) {
		this.uri = uri;
		this._text = text;
		this._savedText = savedText;
		this._encoding = encoding;
		this._eol = detectEol(text);
		this._version = version;
		this._lineIndex = new LineIndex(text);
	}

	/** Reads the file with `workspace.fs`; a backup, when present, becomes the buffer. */
	static async open(
		uri: vscode.Uri,
		backupId: string | undefined,
		token: vscode.CancellationToken
	): Promise<EcucDocument> {
		const diskBytes = await vscode.workspace.fs.readFile(uri);
		const diskEncoding = detectEncoding(diskBytes) ?? DEFAULT_ENCODING;
		const diskText = decode(diskBytes, diskEncoding);
		const backup = backupId === undefined ? undefined : await readBackup(backupId, token);
		if (backup === undefined) {
			return new EcucDocument(uri, diskText, diskText, diskEncoding, 1);
		}
		return new EcucDocument(uri, backup.text, diskText, backup.encoding, 2);
	}

	get text(): string {
		return this._text;
	}

	get contentId(): string {
		return `${this.uri.toString()}:${this._version}`;
	}

	get version(): number {
		return this._version;
	}

	get dirty(): boolean {
		return this._text !== this._savedText;
	}

	get encoding(): DetectedEncoding {
		return this._encoding;
	}

	get eol(): EcucEndOfLine {
		return this._eol;
	}

	get lineCount(): number {
		return this._lineIndex.lineCount;
	}

	get onDidDispose(): vscode.Event<void> {
		return this.disposeEmitter.event;
	}

	/** Line/character of a UTF-16 offset, clamped into the buffer. */
	positionAt(offset: number): vscode.Position {
		const position = this._lineIndex.positionAt(offset);
		return new vscode.Position(position.line, position.character);
	}

	/** UTF-16 offset of a line/character position, clamped into the buffer. */
	offsetAt(position: vscode.Position): number {
		const starts = this._lineIndex.starts;
		const line = Math.max(0, Math.min(position.line, starts.length - 1));
		const lineStart = starts[line];
		const next = starts[line + 1] ?? this._text.length;
		let lineEnd = next;
		if (lineEnd > lineStart && this._text.charCodeAt(lineEnd - 1) === 10) {
			lineEnd -= 1;
			if (lineEnd > lineStart && this._text.charCodeAt(lineEnd - 1) === 13) {
				lineEnd -= 1;
			}
		} else if (lineEnd > lineStart && this._text.charCodeAt(lineEnd - 1) === 13) {
			lineEnd -= 1;
		}
		return Math.min(lineStart + Math.max(0, position.character), lineEnd);
	}

	/** The buffer text under a host range, for callers that check a planned span. */
	slice(start: number, end: number): string {
		return this._text.slice(start, end);
	}

	/**
	 * Applies non-overlapping edits to the buffer in one version bump and returns
	 * the edits that would undo them (offsets into the new text).
	 */
	applyEdits(edits: readonly EcucTextEdit[]): EcucTextEdit[] {
		if (edits.length === 0) {
			return [];
		}
		const ordered = [...edits].sort((left, right) => left.start - right.start || left.end - right.end);
		let previousEnd = -1;
		for (const edit of ordered) {
			if (
				!Number.isInteger(edit.start) ||
				!Number.isInteger(edit.end) ||
				edit.start < 0 ||
				edit.end < edit.start ||
				edit.end > this._text.length ||
				edit.start < previousEnd
			) {
				throw new Error('the edit span is outside the buffer or overlaps another edit');
			}
			previousEnd = edit.end;
		}
		const inverse: EcucTextEdit[] = [];
		const original = this._text;
		let text = original;
		let delta = 0;
		for (const edit of ordered) {
			const start = edit.start + delta;
			const end = edit.end + delta;
			inverse.push({
				start,
				end: start + edit.text.length,
				text: original.slice(edit.start, edit.end)
			});
			text = text.slice(0, start) + edit.text + text.slice(end);
			delta += edit.text.length - (edit.end - edit.start);
		}
		if (text === this._text) {
			return [];
		}
		this.replaceText(text);
		return inverse;
	}

	/** The current bytes, including the BOM the file arrived with. */
	encode(): Uint8Array {
		return encode(this._text, this._encoding);
	}

	/** Marks the buffer as matching the file on disk. */
	markSaved(): void {
		this._savedText = this._text;
	}

	/** Replaces the buffer with a fresh disk read, keeping the document identity. */
	restore(text: string, encoding: DetectedEncoding): void {
		this._encoding = encoding;
		this._savedText = text;
		this.replaceText(text);
	}

	dispose(): void {
		if (this._disposed) {
			return;
		}
		this._disposed = true;
		this.disposeEmitter.fire();
		this.disposeEmitter.dispose();
	}

	private replaceText(text: string): void {
		this._text = text;
		this._eol = detectEol(text);
		this._lineIndex = new LineIndex(text);
		this._version += 1;
	}
}

async function readBackup(backupId: string, token: vscode.CancellationToken): Promise<EcucBackup | undefined> {
	try {
		const uri = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(backupId) ? vscode.Uri.parse(backupId) : vscode.Uri.file(backupId);
		const bytes = await vscode.workspace.fs.readFile(uri);
		if (token.isCancellationRequested) {
			return undefined;
		}
		const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
		return isBackup(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

/** Writes the dirty buffer for VS Code's hot-exit restore. */
export async function writeEcucBackup(
	document: EcucDocument,
	destination: vscode.Uri,
	token: vscode.CancellationToken
): Promise<void> {
	const payload: EcucBackup = { version: 1, encoding: document.encoding, text: document.text };
	const bytes = new TextEncoder().encode(JSON.stringify(payload));
	if (!token.isCancellationRequested) {
		await vscode.workspace.fs.writeFile(destination, bytes);
	}
}
