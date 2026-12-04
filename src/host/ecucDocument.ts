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

/** One replacement in UTF-16 offsets into the text it is applied to. */
export interface EcucTextEdit {
	start: number;
	end: number;
	text: string;
}

/** The default when the file has no BOM and no XML declaration. */
export const DEFAULT_ENCODING: DetectedEncoding = { label: 'utf-8', bomBytes: 0 };

/** Above this, VS Code cannot synchronize a text document; use a host buffer. */
export const TEXT_DOCUMENT_SYNC_LIMIT_BYTES = 50 * 1024 * 1024;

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

/** Backup header written before the raw encoded buffer. */
interface EcucBackupHeader {
	version: 1;
	encoding: DetectedEncoding;
	byteLength: number;
}

/** Decoded backup payload: the buffer text and the encoding it was written with. */
interface EcucBackup {
	text: string;
	encoding: DetectedEncoding;
}

type EcucEndOfLine = '\n' | '\r\n' | '\r';

/** The encoding a file's bytes declare or carry; UTF-8 when neither is present. */
export function detectEcucEncoding(bytes: Uint8Array): DetectedEncoding {
	return detectEncoding(bytes) ?? DEFAULT_ENCODING;
}

/** Decodes bytes with the detected or supplied encoding, skipping its BOM. */
export function decodeEcucBytes(
	bytes: Uint8Array,
	encoding: DetectedEncoding = detectEcucEncoding(bytes)
): string {
	return new TextDecoder(encoding.label).decode(bytes.subarray(encoding.bomBytes));
}

function detectEol(text: string): EcucEndOfLine {
	return eolOf(text.indexOf('\r\n'), text.indexOf('\n'), text.indexOf('\r'));
}

function eolOf(crlf: number, lf: number, cr: number): EcucEndOfLine {
	if (hasCrlf(crlf, lf)) {
		return '\r\n';
	}
	return lf !== -1 ? '\n' : cr !== -1 ? '\r' : '\n';
}

function hasCrlf(crlf: number, lf: number): boolean {
	return crlf !== -1 && (lf === -1 || crlf <= lf + 1);
}

/** Encodes the buffer with the original BOM, so an unchanged save is byte-identical. */
function encode(text: string, encoding: DetectedEncoding): Uint8Array | undefined {
	const body = encodeBody(text, encoding.label);
	if (body === undefined) {
		return undefined;
	}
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

function encodeBody(text: string, label: string): Uint8Array | undefined {
	if (isUtf16(label)) {
		return encodeUtf16(text, label === 'utf-16be');
	}
	if (isSingleByte(label)) {
		return encodeSingleByte(text, cp1252Byte);
	}
	return new TextEncoder().encode(text);
}

function isUtf16(label: string): boolean {
	return label === 'utf-16le' || label === 'utf-16be';
}

function isSingleByte(label: string): boolean {
	return label === 'iso-8859-1' || label === 'windows-1252';
}

function cp1252Byte(code: number): number | undefined {
	const mapped = CP1252_BYTES.get(code);
	if (mapped !== undefined) {
		return mapped;
	}
	return code <= 0xff ? code : undefined;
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

function encodeSingleByte(
	text: string,
	byteFor: (code: number) => number | undefined
): Uint8Array | undefined {
	const bytes = new Uint8Array(text.length);
	for (let at = 0; at < text.length; at++) {
		const byte = byteFor(text.charCodeAt(at));
		if (byte === undefined) {
			return undefined;
		}
		bytes[at] = byte;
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

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null;
}

function warnUnreadableBackup(
	uri: vscode.Uri,
	backupId: string | undefined,
	backup: EcucBackup | undefined
): void {
	if (backupId !== undefined && backup === undefined) {
		void vscode.window.showWarningMessage(
			`The recovery backup for "${uri.fsPath}" could not be read; opened the file on disk instead.`
		);
	}
}

function isBackupHeader(value: unknown): value is EcucBackupHeader {
	if (!isRecord(value) || value.version !== 1) {
		return false;
	}
	return isDetectedEncoding(value.encoding) && isByteLength(value.byteLength);
}

function isByteLength(value: unknown): value is number {
	return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

export class EcucDocument implements vscode.CustomDocument {
	private _uri: vscode.Uri;

	private _text: string;
	private _savedText: string;
	private _encoding: DetectedEncoding;
	private _eol: EcucEndOfLine;
	private _version: number;
	private _sizeBytes: number;
	private _disposed = false;
	private readonly disposeEmitter = new vscode.EventEmitter<void>();

	private constructor(
		uri: vscode.Uri,
		text: string,
		savedText: string,
		encoding: DetectedEncoding,
		version: number,
		sizeBytes: number
	) {
		this._uri = uri;
		this._text = text;
		this._savedText = savedText;
		this._encoding = encoding;
		this._eol = detectEol(text);
		this._version = version;
		this._sizeBytes = sizeBytes;
	}

	/** Reads the file with `workspace.fs`; a backup, when present, becomes the buffer. */
	static async open(
		uri: vscode.Uri,
		backupId: string | undefined,
		token: vscode.CancellationToken
	): Promise<EcucDocument> {
		const diskBytes = await vscode.workspace.fs.readFile(uri);
		const diskEncoding = detectEcucEncoding(diskBytes);
		const diskText = decodeEcucBytes(diskBytes, diskEncoding);
		const backup = backupId === undefined ? undefined : await readBackup(backupId, token);
		warnUnreadableBackup(uri, backupId, backup);
		return backup === undefined
			? new EcucDocument(uri, diskText, diskText, diskEncoding, 1, diskBytes.length)
			: new EcucDocument(uri, backup.text, diskText, backup.encoding, 2, diskBytes.length);
	}

	get uri(): vscode.Uri {
		return this._uri;
	}

	get text(): string {
		return this._text;
	}

	get contentId(): string {
		return `${this._uri.toString()}:${this._version}`;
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

	/** The byte length read from disk at open or the last restore. */
	get sizeBytes(): number {
		return this._sizeBytes;
	}

	/** Moves the document identity after Save As. */
	moveTo(uri: vscode.Uri): void {
		this._uri = uri;
	}

	get onDidDispose(): vscode.Event<void> {
		return this.disposeEmitter.event;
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
		const ordered = validateEdits(edits, this._text.length);
		const applied = applyOrdered(this._text, ordered);
		if (applied.text === this._text) {
			return [];
		}
		this.replaceText(applied.text);
		return applied.inverse;
	}

	/** The current bytes, including the BOM the file arrived with; undefined when unmappable. */
	encode(): Uint8Array | undefined {
		return encode(this._text, this._encoding);
	}

	/** Marks the buffer as matching the file on disk. */
	markSaved(sizeBytes?: number): void {
		this._savedText = this._text;
		if (sizeBytes !== undefined) {
			this._sizeBytes = sizeBytes;
		}
	}

	/** Replaces the buffer with a fresh disk read, keeping the document identity. */
	restore(text: string, encoding: DetectedEncoding, sizeBytes?: number): void {
		this._encoding = encoding;
		this._savedText = text;
		if (sizeBytes !== undefined) {
			this._sizeBytes = sizeBytes;
		}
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
		this._version += 1;
	}
}

function validateEdits(edits: readonly EcucTextEdit[], length: number): EcucTextEdit[] {
	const ordered = [...edits].sort((left, right) => left.start - right.start || left.end - right.end);
	let previousEnd = -1;
	for (const edit of ordered) {
		if (invalidEdit(edit, previousEnd, length)) {
			throw new Error('the edit span is outside the buffer or overlaps another edit');
		}
		previousEnd = edit.end;
	}
	return ordered;
}

function invalidEdit(edit: EcucTextEdit, previousEnd: number, length: number): boolean {
	return !integerOrder(edit) || edit.end > length || edit.start < previousEnd;
}

function integerOrder(edit: EcucTextEdit): boolean {
	return (
		Number.isInteger(edit.start) &&
		Number.isInteger(edit.end) &&
		edit.start >= 0 &&
		edit.end >= edit.start
	);
}

function applyOrdered(
	original: string,
	ordered: readonly EcucTextEdit[]
): { text: string; inverse: EcucTextEdit[] } {
	const inverse: EcucTextEdit[] = [];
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
	return { text, inverse };
}

async function readBackup(backupId: string, token: vscode.CancellationToken): Promise<EcucBackup | undefined> {
	try {
		const bytes = await vscode.workspace.fs.readFile(backupUri(backupId));
		return token.isCancellationRequested ? undefined : parseBackup(bytes);
	} catch {
		return undefined;
	}
}

function backupUri(backupId: string): vscode.Uri {
	return /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(backupId) ? vscode.Uri.parse(backupId) : vscode.Uri.file(backupId);
}

function parseBackup(bytes: Uint8Array): EcucBackup | undefined {
	const breakAt = bytes.indexOf(10);
	if (breakAt <= 0) {
		return undefined;
	}
	const header = parseBackupHeader(bytes, breakAt);
	if (header === undefined) {
		return undefined;
	}
	const body = bytes.subarray(breakAt + 1);
	if (body.length !== header.byteLength) {
		return undefined;
	}
	return { text: decodeEcucBytes(body, header.encoding), encoding: header.encoding };
}

function parseBackupHeader(bytes: Uint8Array, breakAt: number): EcucBackupHeader | undefined {
	try {
		const header: unknown = JSON.parse(new TextDecoder().decode(bytes.subarray(0, breakAt)));
		return isBackupHeader(header) ? header : undefined;
	} catch {
		return undefined;
	}
}

/** The bytes for one backup: a JSON header line followed by the encoded buffer. */
function backupPayload(document: EcucDocument): Uint8Array | undefined {
	const body = document.encode();
	if (body === undefined) {
		return undefined;
	}
	const header: EcucBackupHeader = {
		version: 1,
		encoding: document.encoding,
		byteLength: body.length
	};
	const headerBytes = new TextEncoder().encode(`${JSON.stringify(header)}\n`);
	const bytes = new Uint8Array(headerBytes.length + body.length);
	bytes.set(headerBytes, 0);
	bytes.set(body, headerBytes.length);
	return bytes;
}

interface BackupJob {
	running: Promise<void>;
	next?: Uint8Array;
}

/** One in-flight backup write per destination; rapid calls keep only the latest bytes. */
const backupJobs = new Map<string, BackupJob>();

/** Writes the dirty buffer for VS Code's hot-exit restore. */
export function writeEcucBackup(
	document: EcucDocument,
	destination: vscode.Uri,
	token: vscode.CancellationToken
): Promise<void> {
	const bytes = backupPayload(document);
	if (bytes === undefined) {
		void vscode.window.showWarningMessage(`Cannot encode this document as ${document.encoding.label}; backup skipped.`);
		return Promise.resolve();
	}
	if (token.isCancellationRequested) {
		return Promise.resolve();
	}
	const key = destination.toString();
	const running = backupJobs.get(key);
	if (running !== undefined) {
		running.next = bytes;
		return running.running;
	}
	const job: BackupJob = { running: Promise.resolve(), next: bytes };
	job.running = (async () => {
		while (true) {
			const payload = job.next;
			if (payload !== undefined) {
				job.next = undefined;
				await vscode.workspace.fs.writeFile(destination, payload);
				continue;
			}
			// Yield once so a call that arrives as the loop drains still lands in `next`.
			await new Promise((resolve) => setTimeout(resolve, 0));
			if (job.next === undefined) {
				return;
			}
		}
	})().finally(() => {
		backupJobs.delete(key);
	});
	backupJobs.set(key, job);
	return job.running;
}
