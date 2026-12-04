/**
 * The custom editor lifecycle: open through `openCustomDocument`, edit the buffer
 * through the page protocol, then undo/redo, save, revert and backup. The panel is
 * a stub because `@vscode/test-electron` has no webview DOM; the file writes and the
 * document buffer are real.
 */
import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

import { buildRows } from '../../core/ecuc/renderRows';
import { scanEcucValues } from '../../core/ecuc/scanner';
import { EcucCustomEditorProvider } from '../../host/ecucCustomEditorProvider';
import { EcucDocument } from '../../host/ecucDocument';
import { repoRoot, sleep } from './testUtils';

interface StubPanel {
	panel: vscode.WebviewPanel;
	send(message: unknown): Promise<void>;
}

function stubPanel(): StubPanel {
	const listeners: Array<(message: unknown) => void> = [];
	const raw = {
		webview: {
			options: {},
			html: '',
			cspSource: 'https://webview.test',
			asWebviewUri: (uri: vscode.Uri) => uri,
			onDidReceiveMessage: (listener: (message: unknown) => void) => {
				listeners.push(listener);
				return new vscode.Disposable(() => undefined);
			},
			postMessage: () => Promise.resolve(true),
		},
		title: '',
		reveal: () => undefined,
		onDidDispose: () => new vscode.Disposable(() => undefined),
	};
	return {
		panel: raw as unknown as vscode.WebviewPanel,
		send: async (message) => {
			for (const listener of listeners) {
				listener(message);
			}
		},
	};
}

async function waitFor(what: string, predicate: () => boolean, timeoutMs = 5000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) {
			return;
		}
		await sleep(25);
	}
	assert.fail(`timed out waiting for ${what}`);
}

function nodeId(text: string, label: string): string {
	const row = buildRows(scanEcucValues(text), { sort: 'all' }).rows.find((candidate) => candidate.label === label);
	assert.ok(row !== undefined, `no row labelled ${label}`);
	return row.id;
}

interface Fixture {
	uri: vscode.Uri;
	provider: EcucCustomEditorProvider;
	stub: StubPanel;
	document: EcucDocument;
}

async function openFixture(): Promise<Fixture> {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecuc-custom-'));
	const uri = vscode.Uri.file(path.join(dir, 'numeric.arxml'));
	fs.copyFileSync(path.join(repoRoot, 'src', 'test', 'fixtures', 'editing', 'numeric.arxml'), uri.fsPath);
	const token = new vscode.CancellationTokenSource().token;
	const provider = new EcucCustomEditorProvider();
	const document = await provider.openCustomDocument(
		uri,
		{ backupId: undefined, untitledDocumentData: undefined },
		token
	);
	const stub = stubPanel();
	provider.resolveCustomEditor(document, stub.panel, token);
	return { uri, provider, stub, document };
}

suite('ECUC custom editor lifecycle', () => {
	test('open, edit, undo, redo, save and revert keep the buffer and dirty state in step', async () => {
		const { uri, provider, stub, document } = await openFixture();
		const original = document.text;
		const count = nodeId(original, 'Count');
		const token = new vscode.CancellationTokenSource().token;
		let changeEvents = 0;
		const events: Array<vscode.CustomDocumentEditEvent<EcucDocument>> = [];
		const subscription = provider.onDidChangeCustomDocument((event) => {
			changeEvents += 1;
			if ('undo' in event) {
				events.push(event);
			}
		});

		await stub.send({ type: 'edit', nodeId: count, field: 'value', value: '42' });
		await waitFor('the value edit', () => document.text.includes('<VALUE>42</VALUE>'));
		assert.strictEqual(document.dirty, true);
		assert.ok(changeEvents > 0, 'the custom document edit event fires for an edit');

		await events.at(-1)!.undo!();
		await waitFor('the undo', () => document.text === original);
		assert.strictEqual(document.dirty, false);

		await events.at(-1)!.redo!();
		await waitFor('the redo', () => document.text.includes('<VALUE>42</VALUE>'));

		await provider.saveCustomDocument(document, token);
		assert.strictEqual(document.dirty, false);
		assert.strictEqual(
			fs.readFileSync(uri.fsPath, 'utf8'),
			fs.readFileSync(path.join(repoRoot, 'src', 'test', 'fixtures', 'editing', 'numeric.expected.arxml'), 'utf8')
		);

		const limit = nodeId(document.text, 'Limit');
		await stub.send({ type: 'edit', nodeId: limit, field: 'value', value: '20' });
		await waitFor('the second edit', () => document.text.includes('<VALUE>20</VALUE>'));
		assert.strictEqual(document.dirty, true);

		await provider.revertCustomDocument(document, token);
		assert.strictEqual(document.dirty, false);
		assert.strictEqual(document.text.includes('<VALUE>20</VALUE>'), false);
		assert.strictEqual(
			fs.readFileSync(uri.fsPath, 'utf8'),
			fs.readFileSync(path.join(repoRoot, 'src', 'test', 'fixtures', 'editing', 'numeric.expected.arxml'), 'utf8')
		);
		subscription.dispose();
	});

	test('a dirty buffer backs up and reopens with the same bytes', async () => {
		const { uri, provider, stub, document } = await openFixture();
		const count = nodeId(document.text, 'Count');
		const token = new vscode.CancellationTokenSource().token;

		await stub.send({ type: 'edit', nodeId: count, field: 'value', value: '42' });
		await waitFor('the value edit', () => document.text.includes('<VALUE>42</VALUE>'));

		const destination = vscode.Uri.file(path.join(os.tmpdir(), `ecuc-backup-${Date.now()}.json`));
		const backup = await provider.backupCustomDocument(
			document,
			{ destination } as vscode.CustomDocumentBackupContext,
			token
		);
		const restored = await provider.openCustomDocument(
			uri,
			{ backupId: backup.id, untitledDocumentData: undefined },
			token
		);
		assert.strictEqual(restored.text, document.text);
		assert.strictEqual(restored.dirty, true);

		backup.delete();
		restored.dispose();
	});
});
