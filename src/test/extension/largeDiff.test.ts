/**
 * The diff side seam: above the sync ceiling a side is a host buffer, not a
 * TextDocument. These tests force that path with a 1-byte threshold so they run
 * quickly on the normal fixtures, then exercise copy, save, restore, search and
 * reveal against the buffer.
 */
import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

import { fixtureText } from '../core/modelTestUtils';
import {
	DEFAULT_BUFFER_SIDE_LIMIT_BYTES,
	readDiffSide,
	prepareSide,
	type DiffSide,
} from '../../host/diffPanel';
import { resolveEngine } from '../../host/engine/engineLoader';
import { repoRoot } from './testUtils';

function scratchPair(): { dir: string; left: vscode.Uri; right: vscode.Uri } {
	const folder = vscode.workspace.workspaceFolders?.[0];
	assert.ok(folder, 'the test host has a workspace folder');
	const dir = fs.mkdtempSync(path.join(folder.uri.fsPath, 'arxml-large-diff-'));
	const leftFile = path.join(dir, 'left.arxml');
	const rightFile = path.join(dir, 'right.arxml');
	fs.writeFileSync(leftFile, fixtureText('diff/left.arxml'), 'utf8');
	fs.writeFileSync(rightFile, fixtureText('diff/right.arxml'), 'utf8');
	return { dir, left: vscode.Uri.file(leftFile), right: vscode.Uri.file(rightFile) };
}

function spyTextDocuments(): { calls: string[]; restore(): void } {
	const workspace = vscode.workspace as unknown as {
		openTextDocument: typeof vscode.workspace.openTextDocument;
	};
	const calls: string[] = [];
	const saved = workspace.openTextDocument;
	workspace.openTextDocument = (async (uri: unknown) => {
		calls.push(String(uri));
		return saved(uri as vscode.Uri);
	}) as typeof vscode.workspace.openTextDocument;
	return { calls, restore: () => (workspace.openTextDocument = saved) };
}

suite('large diff sides', () => {
	test('small sides still open as TextDocuments', async () => {
		const { dir, left } = scratchPair();
		const spy = spyTextDocuments();
		try {
			const side = await readDiffSide(left, DEFAULT_BUFFER_SIDE_LIMIT_BYTES);
			assert.ok(side, 'the side opened');
			assert.ok(spy.calls.includes(left.toString()), 'the small path uses the text document');
		} finally {
			spy.restore();
			fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
		}
	});

	test('a forced buffer side opens, copies, saves, restores and reveals without a TextDocument', async () => {
		const { dir, left } = scratchPair();
		let revealed: { uri: vscode.Uri; range: { start: number; end: number } } | undefined;
		const spy = spyTextDocuments();
		try {
			const side = await readDiffSide(left, 1, async (uri, range) => {
				revealed = { uri, range };
			});
			assert.ok(side, 'the buffer side opened');
			assert.ok(!spy.calls.includes(left.toString()), 'the large path never opens a TextDocument');
			assert.strictEqual(side.text(), fixtureText('diff/left.arxml'));

			const from = side.text().indexOf('<VALUE>7</VALUE>');
			assert.ok(from >= 0, 'the fixture has the copied value');
			assert.ok(await side.applyEdit(from, from + '<VALUE>7</VALUE>'.length, '<VALUE>9</VALUE>'));
			assert.strictEqual(side.dirty(), true);
			assert.ok(side.text().includes('<VALUE>9</VALUE>'));

			assert.strictEqual(await side.save(), 'saved');
			assert.strictEqual(side.dirty(), false);
			assert.ok(fs.readFileSync(left.fsPath, 'utf8').includes('<VALUE>9</VALUE>'));

			fs.writeFileSync(left.fsPath, side.text().replace('<VALUE>9</VALUE>', '<VALUE>11</VALUE>'), 'utf8');
			await side.reload();
			assert.ok(side.text().includes('<VALUE>11</VALUE>'), 'reload re-reads disk');
			assert.strictEqual(side.dirty(), false);

			const at = side.text().indexOf('<VALUE>11</VALUE>');
			await side.reveal({ start: at, end: at + '<VALUE>11</VALUE>'.length });
			assert.strictEqual(revealed?.uri.toString(), left.toString());
			assert.strictEqual(revealed?.range.start, at);
			side.dispose?.();
		} finally {
			spy.restore();
			fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
		}
	});

	test('a buffer save refuses when the disk file changed after open', async () => {
		const { dir, left } = scratchPair();
		const side = await readDiffSide(left, 1);
		assert.ok(side);
		const at = side.text().indexOf('<VALUE>7</VALUE>');
		assert.ok(await side.applyEdit(at, at + '<VALUE>7</VALUE>'.length, '<VALUE>9</VALUE>'));
		// Another writer changes the file after the side recorded its disk stamp.
		fs.writeFileSync(left.fsPath, `${side.text()}\n<!-- other writer -->`, 'utf8');
		await new Promise((resolve) => setTimeout(resolve, 25));
		assert.strictEqual(await side.save(), 'refused');
		assert.ok(side.text().includes('<VALUE>9</VALUE>'), 'the buffer keeps the local edit');
		side.dispose?.();
		fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
	});

	test('a buffer save refuses unmappable Windows-1252 text with a warning', async () => {
		const folder = vscode.workspace.workspaceFolders?.[0];
		assert.ok(folder);
		const dir = fs.mkdtempSync(path.join(folder.uri.fsPath, 'arxml-large-diff-cp1252-'));
		const file = path.join(dir, 'cp1252.arxml');
		const body = '<?xml version="1.0" encoding="windows-1252"?>\n<A>';
		const bytes = new Uint8Array(body.length + 1);
		for (let at = 0; at < body.length; at++) {
			bytes[at] = body.charCodeAt(at);
		}
		bytes[body.length] = 0x80;
		fs.writeFileSync(file, bytes);
		const uri = vscode.Uri.file(file);
		const side = await readDiffSide(uri, 1);
		assert.ok(side);
		const warningApi = vscode.window as unknown as {
			showWarningMessage: typeof vscode.window.showWarningMessage;
		};
		const saved = warningApi.showWarningMessage;
		let warned = '';
		warningApi.showWarningMessage = (async (message: unknown) => {
			warned = String(message);
			return undefined;
		}) as typeof vscode.window.showWarningMessage;
		try {
			await side.applyEdit(side.text().length, side.text().length, '\u{1f600}');
			assert.strictEqual(await side.save(), 'refused');
			assert.match(warned, /cannot encode.*windows-1252/i);
		} finally {
			warningApi.showWarningMessage = saved;
			side.dispose?.();
			fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
		}
	});

	test('the engine searches and diffs buffer-backed sides', async function () {
		this.timeout(60_000);
		const { dir, left, right } = scratchPair();
		const engine = await resolveEngine(repoRoot);
		try {
			const leftSide = (await readDiffSide(left, 1)) as DiffSide;
			const rightSide = (await readDiffSide(right, 1)) as DiffSide;
			const preparedLeft = await prepareSide(engine, leftSide);
			const preparedRight = await prepareSide(engine, rightSide);
			const leftEngine = {
				docId: preparedLeft.docId,
				name: 'left.arxml',
				path: left.toString(),
			};
			const rightEngine = {
				docId: preparedRight.docId,
				name: 'right.arxml',
				path: right.toString(),
			};
			await engine.computeDiff(leftEngine, rightEngine, { semanticMatching: false });
			assert.ok(engine.searchDiff, 'the engine supports diff search');
			const found = await engine.searchDiff(
				leftEngine,
				rightEngine,
				'alpha',
				{ caseSensitive: false, wholeWord: false, regex: false },
				false
			);
			assert.ok(found.total > 0, 'search answers for the buffer sides');
			leftSide.dispose?.();
			rightSide.dispose?.();
		} finally {
			engine.dispose();
			fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
		}
	});
});
