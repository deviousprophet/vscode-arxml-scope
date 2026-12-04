/**
 * The ECUC custom document's buffer: decoding, edits, version, dirty, encoding and
 * backups. These are the pieces the custom editor relies on instead of a
 * `TextDocument`, so they are tested without a panel.
 */
import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

import { EcucDocument, writeEcucBackup } from '../../host/ecucDocument';

const utf8 = new TextEncoder();

function tempDirectory(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), 'ecuc-document-'));
}

async function write(uri: vscode.Uri, bytes: Uint8Array): Promise<void> {
	await vscode.workspace.fs.writeFile(uri, bytes);
}

function utf16le(text: string): Uint8Array {
	const body = new Uint8Array(text.length * 2);
	for (let at = 0; at < text.length; at++) {
		const code = text.charCodeAt(at);
		body[at * 2] = code & 0xff;
		body[at * 2 + 1] = code >>> 8;
	}
	return body;
}

function withBom(bom: readonly number[], body: Uint8Array): Uint8Array {
	const bytes = new Uint8Array(bom.length + body.length);
	bytes.set(bom, 0);
	bytes.set(body, bom.length);
	return bytes;
}

suite('ECUC document buffer', () => {
	const token = new vscode.CancellationTokenSource().token;

	test('reads, edits, undoes and saves UTF-8 with CRLF', async () => {
		const dir = tempDirectory();
		const uri = vscode.Uri.file(path.join(dir, 'utf8.arxml'));
		const text = '<?xml version="1.0" encoding="UTF-8"?>\r\n<AUTOSAR>\r\n</AUTOSAR>\r\n';
		await write(uri, utf8.encode(text));

		const document = await EcucDocument.open(uri, undefined, token);
		assert.strictEqual(document.text, text);
		assert.strictEqual(document.version, 1);
		assert.strictEqual(document.dirty, false);
		assert.strictEqual(document.encoding.label, 'utf-8');
		assert.strictEqual(document.eol, '\r\n');

		const insertAt = text.indexOf('<AUTOSAR>');
		const inverse = document.applyEdits([{ start: insertAt, end: insertAt, text: '<X/>' }]);
		assert.strictEqual(document.text, text.replace('<AUTOSAR>', '<X/><AUTOSAR>'));
		assert.strictEqual(document.version, 2);
		assert.strictEqual(document.dirty, true);

		document.applyEdits(inverse);
		assert.strictEqual(document.text, text);
		assert.strictEqual(document.dirty, false);

		document.applyEdits([{ start: 0, end: 0, text: ' ' }]);
		document.markSaved();
		assert.strictEqual(document.dirty, false);
		const saved = document.encode();
		assert.ok(saved, 'the document encodes');
		await write(uri, saved);
		assert.deepStrictEqual(fs.readFileSync(uri.fsPath), Buffer.from(saved));
	});

	test('keeps a UTF-16LE BOM and decodes the file', async () => {
		const dir = tempDirectory();
		const uri = vscode.Uri.file(path.join(dir, 'utf16.arxml'));
		const text = '<?xml version="1.0" encoding="UTF-16"?>\r\n<AUTOSAR/>\r\n';
		await write(uri, withBom([0xff, 0xfe], utf16le(text)));

		const document = await EcucDocument.open(uri, undefined, token);
		assert.strictEqual(document.encoding.label, 'utf-16le');
		assert.strictEqual(document.encoding.bomBytes, 2);
		assert.strictEqual(document.text, text);
		assert.strictEqual(document.eol, '\r\n');

		const saved = document.encode();
		assert.ok(saved, 'the document encodes');
		assert.deepStrictEqual([...saved.subarray(0, 2)], [0xff, 0xfe]);
		const decoded = new TextDecoder('utf-16le').decode(saved.subarray(2));
		assert.strictEqual(decoded, text);
	});

	test('round-trips a Windows-1252 document without mutating bytes', async () => {
		const dir = tempDirectory();
		const uri = vscode.Uri.file(path.join(dir, 'cp1252.arxml'));
		const ascii = '<?xml version="1.0" encoding="windows-1252"?>\r\n<A>';
		const bytes = new Uint8Array(ascii.length + 3);
		for (let at = 0; at < ascii.length; at++) {
			bytes[at] = ascii.charCodeAt(at);
		}
		bytes[ascii.length] = 0x80;
		bytes[ascii.length + 1] = 0x92;
		bytes[ascii.length + 2] = 0x3c;
		await write(uri, bytes);

		const document = await EcucDocument.open(uri, undefined, token);
		assert.strictEqual(document.encoding.label, 'windows-1252');
		assert.ok(document.text.includes('\u20ac'));
		assert.ok(document.text.includes('\u2019'));

		const saved = document.encode();
		assert.ok(saved, 'the document encodes');
		assert.deepStrictEqual([...saved.subarray(ascii.length, ascii.length + 2)], [0x80, 0x92]);
	});

	test('reports the on-disk byte length', async () => {
		const dir = tempDirectory();
		const uri = vscode.Uri.file(path.join(dir, 'bytes.arxml'));
		const text = '<AUTOSAR>\u20ac</AUTOSAR>';
		const bytes = withBom([0xef, 0xbb, 0xbf], utf8.encode(text));
		await write(uri, bytes);
		const document = await EcucDocument.open(uri, undefined, token);
		assert.strictEqual(document.sizeBytes, bytes.length);
	});

	test('refuses to encode unmappable Windows-1252 characters', async () => {
		const dir = tempDirectory();
		const uri = vscode.Uri.file(path.join(dir, 'cp1252-refuse.arxml'));
		const ascii = '<?xml version="1.0" encoding="windows-1252"?>\n<A>';
		const bytes = new Uint8Array(ascii.length + 1);
		for (let at = 0; at < ascii.length; at++) {
			bytes[at] = ascii.charCodeAt(at);
		}
		bytes[ascii.length] = 0x80;
		await write(uri, bytes);
		const document = await EcucDocument.open(uri, undefined, token);
		document.applyEdits([{ start: document.text.length, end: document.text.length, text: '\u{1f600}' }]);
		assert.strictEqual(document.encode(), undefined, 'the emoji is not representable');
	});

	test('warns and falls back to disk when a backup cannot be parsed', async () => {
		const dir = tempDirectory();
		const uri = vscode.Uri.file(path.join(dir, 'bad-backup.arxml'));
		await write(uri, utf8.encode('<AUTOSAR>7</AUTOSAR>'));
		const backup = vscode.Uri.file(path.join(dir, 'bad-backup.bin'));
		await write(backup, utf8.encode('not a backup'));

		const warningApi = vscode.window as unknown as {
			showWarningMessage: typeof vscode.window.showWarningMessage;
		};
		const saved = warningApi.showWarningMessage;
		let warned = false;
		warningApi.showWarningMessage = (async () => {
			warned = true;
			return undefined;
		}) as typeof vscode.window.showWarningMessage;
		try {
			const document = await EcucDocument.open(uri, backup.toString(), token);
			assert.strictEqual(document.text, '<AUTOSAR>7</AUTOSAR>');
			assert.strictEqual(document.dirty, false);
			assert.ok(warned, 'the unreadable backup is reported');
			document.dispose();
		} finally {
			warningApi.showWarningMessage = saved;
		}
	});

	test('restores a dirty backup without losing the disk baseline', async () => {
		const dir = tempDirectory();
		const uri = vscode.Uri.file(path.join(dir, 'backup.arxml'));
		const disk = '<AUTOSAR>7</AUTOSAR>';
		await write(uri, utf8.encode(disk));

		const document = await EcucDocument.open(uri, undefined, token);
		document.applyEdits([{ start: 9, end: 10, text: '42' }]);
		const backupUri = vscode.Uri.file(path.join(dir, 'backup.bin'));
		await writeEcucBackup(document, backupUri, token);

		const restored = await EcucDocument.open(uri, backupUri.toString(), token);
		assert.strictEqual(restored.text, '<AUTOSAR>42</AUTOSAR>');
		assert.strictEqual(restored.dirty, true);
		assert.strictEqual(restored.version, 2);

		restored.dispose();
	});
});
