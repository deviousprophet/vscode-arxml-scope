/**
 * Opt-in proof that a file above the old 50 MB TextDocument ceiling opens, edits,
 * saves and reverts entirely through the ECUC custom document.
 *
 * ARXML_LARGE_DOC_PROOF=1 npx vscode-test --grep "LARGE-DOCUMENT-PROOF" --timeout 600000
 * ARXML_LARGE_DOC_PROOF_MIB=100 ... (default 60)
 */
import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

import { buildEcucArxml } from '../benchmarks/ecucLargeFixture';
import { EcucCustomEditorProvider } from '../../host/ecucCustomEditorProvider';
import { EcucDocument } from '../../host/ecucDocument';
import { scanEcucValues } from '../../core/ecuc/scanner';
import { createEngine } from '../../host/engine/coreEngine';
import { EngineClient } from '../../host/engine/engineClient';
import { enginePath } from '../../host/engine/engineLoader';
import { sleep } from './testUtils';
import { completedRows } from '../support/completedRows';

const ROOT = path.resolve(__dirname, '..', '..', '..');
const MiB = 1024 * 1024;
const DEFAULT_FIXTURE_MIB = 25.9;
const DEFAULT_FIXTURE_MODULES = 12;

interface StubPanel {
	panel: vscode.WebviewPanel;
	messages: unknown[];
	send(message: unknown): Promise<void>;
	dispose(): void;
}

function stubPanel(): StubPanel {
	const messages: unknown[] = [];
	const disposeListeners: Array<() => void> = [];
	const listeners: Array<(message: unknown) => void> = [];
	const raw = {
		webview: {
			options: {},
			html: '',
			onDidReceiveMessage: (listener: (message: unknown) => void) => {
				const at = listeners.push(listener) - 1;
				return new vscode.Disposable(() => listeners.splice(at, 1));
			},
			postMessage: (message: unknown) => {
				messages.push(message);
				const type = (message as { type?: string }).type;
				if (type === 'flushEdits') {
					const requestId = (message as { requestId?: number }).requestId;
					setTimeout(() => {
						for (const listener of [...listeners]) {
							listener({ type: 'flushed', requestId });
						}
					}, 0);
				}
				return Promise.resolve(true);
			},
		},
		title: '',
		reveal: () => undefined,
		onDidDispose: (listener: () => void) => {
			disposeListeners.push(listener);
			return new vscode.Disposable(() => undefined);
		},
	};
	return {
		panel: raw as unknown as vscode.WebviewPanel,
		messages,
		send: async (message) => {
			for (const listener of [...listeners]) {
				listener(message);
			}
		},
		dispose: () => disposeListeners.forEach((listener) => listener()),
	};
}

async function waitFor(what: string, predicate: () => boolean, timeoutMs = 120_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) {
			return;
		}
		await sleep(100);
	}
	assert.fail(`timed out waiting for ${what}`);
}

function documentRows(messages: readonly unknown[]): Array<{ id: string; value?: string }> {
	return completedRows(messages);
}

const register = process.env.ARXML_LARGE_DOC_PROOF === '1' ? suite : suite.skip;

register('LARGE-DOCUMENT-PROOF (opt-in)', function () {
	this.timeout(600_000);

	test('TREE-12 opens, edits, saves and reverts a large file without a TextDocument', async () => {
		const targetMiB = Number(process.env.ARXML_LARGE_DOC_PROOF_MIB ?? '60');
		const folder = vscode.workspace.workspaceFolders?.[0];
		assert.ok(folder, 'the test host has a workspace folder');
		const dir = fs.mkdtempSync(path.join(folder.uri.fsPath, 'arxml-large-document-'));
		const file = path.join(dir, 'huge.arxml');
		const moduleCount = Math.max(1, Math.round((targetMiB * DEFAULT_FIXTURE_MODULES) / DEFAULT_FIXTURE_MIB));
		const text = buildEcucArxml('left', { moduleCount });
		fs.writeFileSync(file, text);
		const uri = vscode.Uri.file(file);
		assert.ok(Buffer.byteLength(text) > MiB * 50, 'the fixture is above the old text-document ceiling');

		const config = vscode.workspace.getConfiguration('arxmlScope.ecuc');
		const savedLimit = config.get<number>('largeFileLimitMB');
		const workspace = vscode.workspace as unknown as {
			openTextDocument: typeof vscode.workspace.openTextDocument;
		};
		const openTextDocument = workspace.openTextDocument;
		const opened: string[] = [];
		workspace.openTextDocument = (async (target: unknown) => {
			opened.push(String(target));
			return openTextDocument(target as vscode.Uri);
		}) as typeof vscode.workspace.openTextDocument;

		const token = new vscode.CancellationTokenSource().token;
		const provider = new EcucCustomEditorProvider();
		const stub = stubPanel();
		let document: EcucDocument | undefined;
		try {
			await config.update('largeFileLimitMB', 1000, vscode.ConfigurationTarget.Workspace);
			document = await provider.openCustomDocument(uri, { backupId: undefined, untitledDocumentData: undefined }, token);
			provider.resolveCustomEditor(document, stub.panel, token);
			await stub.send({ type: 'ready' });
			await waitFor('the large row store', () => documentRows(stub.messages).length > 0);

			const rows = documentRows(stub.messages);
			const parameter = rows.find((row) => row.value !== undefined);
			assert.ok(parameter, 'the document has an editable parameter');
			const model = scanEcucValues(document.text);
			const firstParameter = model.modules[0].containers[0].parameters[0];
			assert.ok(await provider.revealOpenOrLarge(uri, firstParameter.range), 'the large target is claimed');
			await waitFor('the large reveal selection', () =>
				stub.messages.some((message) => (message as { type?: string }).type === 'select')
			);
			const value = parameter.value === '1' ? '2' : '1';
			await stub.send({ type: 'edit', nodeId: parameter.id, field: 'value', value });
			await waitFor('the large edit', () =>
				documentRows(stub.messages).some((row) => row.id === parameter.id && row.value === value)
			);

			await provider.saveCustomDocument(document, token);
			assert.strictEqual(document.dirty, false);
			assert.ok(fs.readFileSync(uri.fsPath, 'utf8').includes(`<VALUE>${value}</VALUE>`));
			assert.ok(!opened.includes(uri.toString()), 'the large file never becomes a TextDocument');

			document.applyEdits([
				{ start: document.text.length, end: document.text.length, text: '\n' }
			]);
			await provider.revertCustomDocument(document, token);
			assert.strictEqual(document.dirty, false);
			assert.strictEqual(document.text, fs.readFileSync(uri.fsPath, 'utf8'));
		} finally {
			workspace.openTextDocument = openTextDocument;
			await config.update('largeFileLimitMB', savedLimit, vscode.ConfigurationTarget.Workspace);
			stub.dispose();
			document?.dispose();
			fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
		}
	});

	test('100 MB workspace index load uses chunked upload and answers a projection', async () => {
		const targetMiB = Number(process.env.ARXML_LARGE_DOC_PROOF_MIB ?? '100');
		const moduleCount = Math.max(1, Math.round((targetMiB * DEFAULT_FIXTURE_MODULES) / DEFAULT_FIXTURE_MIB));
		const text = buildEcucArxml('left', { moduleCount });
		assert.ok(Buffer.byteLength(text) > 56 * MiB, 'the fixture exceeds the single-frame limit');
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arxml-large-index-'));
		const uri = path.join(dir, 'large-index.arxml');
		const client = await EngineClient.start({ binary: enginePath(ROOT), root: ROOT });
		try {
			const engine = createEngine(client, 'large-index');
			const loaded = await engine.loadWorkspace(uri, text);
			assert.ok(loaded.elements.length > 0, 'the chunked workspace load produced a projection');
			const docId = await engine.openDocument(uri, () => text, { sort: 'all', sortExcept: [] });
			const projection = await engine.indexProjection?.(docId, uri);
			assert.ok(projection && projection.elements.length > 0, 'the open document projection resolves');
		} finally {
			client.dispose();
			fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
		}
	});
});
