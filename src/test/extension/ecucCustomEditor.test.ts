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

import type { DefinitionInfo } from '../../core/index/indexModel';
import { buildRows } from '../../core/ecuc/renderRows';
import { scanEcucValues } from '../../core/ecuc/scanner';
import { EcucCustomEditorProvider, type DefinitionSource } from '../../host/ecucCustomEditorProvider';
import { EcucDocument } from '../../host/ecucDocument';
import { EngineError } from '../../host/engine/engineClient';
import type { CoreEngine } from '../../host/engine/coreEngine';
import { repoRoot, sleep } from './testUtils';

interface StubPanel {
	panel: vscode.WebviewPanel;
	posted: unknown[];
	send(message: unknown): Promise<void>;
	dispose(): void;
}

const scratchPanels: StubPanel[] = [];

function stubPanel(): StubPanel {
	const listeners: Array<(message: unknown) => void> = [];
	const disposeListeners: Array<() => void> = [];
	const posted: unknown[] = [];
	const raw = {
		webview: {
			options: {},
			html: '',
			cspSource: 'https://webview.test',
			asWebviewUri: (uri: vscode.Uri) => uri,
			onDidReceiveMessage: (listener: (message: unknown) => void) => {
				const at = listeners.push(listener) - 1;
				return new vscode.Disposable(() => listeners.splice(at, 1));
			},
			postMessage: (message: unknown) => {
				posted.push(message);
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
	const stub: StubPanel = {
		panel: raw as unknown as vscode.WebviewPanel,
		posted,
		send: async (message) => {
			for (const listener of [...listeners]) {
				listener(message);
			}
		},
		dispose: () => disposeListeners.forEach((listener) => listener()),
	};
	scratchPanels.push(stub);
	return stub;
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

const scratchDirs: string[] = [];

type WarningApi = {
	showWarningMessage: typeof vscode.window.showWarningMessage;
};

const warningApi = vscode.window as unknown as WarningApi;
let suiteWarning: typeof vscode.window.showWarningMessage;

interface Fixture {
	uri: vscode.Uri;
	provider: EcucCustomEditorProvider;
	stub: StubPanel;
	document: EcucDocument;
}

async function openFixture(source?: DefinitionSource, base?: string, engine?: CoreEngine): Promise<Fixture> {
	// Workspace files use the VS Code watcher; files outside a workspace use the
	// Node polling watcher. Both fixtures are removed in `suiteTeardown`.
	const workspace = base ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? os.tmpdir();
	const dir = fs.mkdtempSync(path.join(workspace, 'ecuc-custom-test-'));
	scratchDirs.push(dir);
	const uri = vscode.Uri.file(path.join(dir, 'numeric.arxml'));
	fs.copyFileSync(path.join(repoRoot, 'src', 'test', 'fixtures', 'editing', 'numeric.arxml'), uri.fsPath);
	const token = new vscode.CancellationTokenSource().token;
	const provider = new EcucCustomEditorProvider(undefined, undefined, source, engine);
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
	suiteSetup(() => {
		// External-change prompts are modal; tests must never open a real one.
		suiteWarning = warningApi.showWarningMessage;
		warningApi.showWarningMessage = (async () => 'Keep My Changes') as typeof vscode.window.showWarningMessage;
	});

	suiteTeardown(async () => {
		warningApi.showWarningMessage = suiteWarning;
		for (const panel of scratchPanels) {
			panel.dispose();
		}
		// The workspace watcher can hold a scratch directory briefly after the panel
		// disposes on Windows; retry asynchronously so later suites see a clean workspace.
		await sleep(50);
		for (const dir of scratchDirs) {
			for (let attempt = 0; ; attempt += 1) {
				try {
					fs.rmSync(dir, { recursive: true, force: true });
					break;
				} catch (error) {
					if (attempt >= 40) {
						throw error;
					}
					await sleep(50);
				}
			}
		}
		scratchDirs.length = 0;
	});

	test('opening registers the buffer with the index source', async () => {
		const tracked: Array<{ uri: string; text: string }> = [];
		const source: DefinitionSource = {
			subscribe: () => ({ dispose: () => undefined }),
			registerOpenDocument: (uri, text) => {
				tracked.push({ uri: uri.toString(), text: text() });
				return { dispose: () => undefined };
			},
		};
		const { document } = await openFixture(source);
		assert.deepStrictEqual(tracked, [{ uri: document.uri.toString(), text: document.text }]);
	});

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

	test('a clean buffer adopts the latest of two rapid external changes', async () => {
		const { uri, document } = await openFixture();
		const first = document.text.replace('<VALUE>7</VALUE>', '<VALUE>8</VALUE>');
		const latest = first.replace('<VALUE>8</VALUE>', '<VALUE>10</VALUE>');
		assert.notStrictEqual(first, document.text, 'the fixture has the expected value');
		fs.writeFileSync(uri.fsPath, first, 'utf8');
		fs.writeFileSync(uri.fsPath, latest, 'utf8');

		await waitFor('the external reload', () => document.text === latest, 6_000);
		assert.strictEqual(document.dirty, false);
	});

	test('a dirty buffer prompts before an external reload', async () => {
		const { uri, provider, stub, document } = await openFixture();
		const count = nodeId(document.text, 'Count');
		const token = new vscode.CancellationTokenSource().token;
		await stub.send({ type: 'edit', nodeId: count, field: 'value', value: '42' });
		await waitFor('the value edit', () => document.text.includes('<VALUE>42</VALUE>'));

		const saved = warningApi.showWarningMessage;
		let warned = false;
		warningApi.showWarningMessage = (async () => {
			warned = true;
			return 'Keep My Changes';
		}) as typeof vscode.window.showWarningMessage;
		try {
			const disk = fs.readFileSync(uri.fsPath, 'utf8');
			const external = disk.replace('<VALUE>7</VALUE>', '<VALUE>9</VALUE>');
			fs.writeFileSync(uri.fsPath, external, 'utf8');
			try {
				await waitFor('the conflict prompt', () => warned, 6_000);
			} catch {
				assert.fail(`warned=${warned} dirty=${document.dirty} changed=${document.text.includes('<VALUE>9</VALUE>')}`);
			}
			assert.ok(document.text.includes('<VALUE>42</VALUE>'), 'keeping the draft leaves the buffer alone');
			assert.strictEqual(document.dirty, true);
			await sleep(200);

			warningApi.showWarningMessage = (async () => 'Reload from Disk') as typeof vscode.window.showWarningMessage;
			const newer = external.replace('<VALUE>9</VALUE>', '<VALUE>11</VALUE>');
			fs.writeFileSync(uri.fsPath, newer, 'utf8');
			await waitFor('the disk reload', () => document.text.includes('<VALUE>11</VALUE>'), 6_000);
			assert.strictEqual(document.dirty, false);
			assert.strictEqual(document.text.includes('<VALUE>42</VALUE>'), false);
			// Let any second watcher event from the same write drain while the stub is
			// still the active dialog service.
			await sleep(300);
		} finally {
			warningApi.showWarningMessage = saved;
		}
		await provider.saveCustomDocument(document, token);
	});

	test('a file outside every workspace folder reloads on external changes', async () => {
		const { uri, document, stub } = await openFixture(undefined, os.tmpdir());
		// `fs.watchFile` takes its baseline stat asynchronously; writing before
		// that baseline is invisible to the watcher. Wait one poll interval.
		await sleep(750);
		const changed = document.text.replace('<VALUE>7</VALUE>', '<VALUE>8</VALUE>');
		fs.writeFileSync(uri.fsPath, changed, 'utf8');
		await waitFor('the polling watcher reload', () => document.text === changed, 12_000);
		assert.strictEqual(document.dirty, false);

		const count = nodeId(document.text, 'Count');
		await stub.send({ type: 'edit', nodeId: count, field: 'value', value: '42' });
		await waitFor('the value edit', () => document.text.includes('<VALUE>42</VALUE>'));

		const saved = warningApi.showWarningMessage;
		let warned = false;
		warningApi.showWarningMessage = (async () => {
			warned = true;
			return 'Keep My Changes';
		}) as typeof vscode.window.showWarningMessage;
		try {
			fs.writeFileSync(uri.fsPath, changed.replace('<VALUE>8</VALUE>', '<VALUE>9</VALUE>'), 'utf8');
			await waitFor('the polling conflict prompt', () => warned, 6_000);
			assert.ok(document.text.includes('<VALUE>42</VALUE>'), 'the draft survives');
			assert.strictEqual(document.dirty, true);
		} finally {
			warningApi.showWarningMessage = saved;
		}
	});

	test('Save As moves the document identity, watcher and index registration', async () => {
		const registered: string[] = [];
		const released: string[] = [];
		let releases = 0;
		const source: DefinitionSource = {
			subscribe: () => ({ dispose: () => undefined }),
			registerOpenDocument: (uri) => {
				registered.push(uri.toString());
				return { dispose: () => (releases += 1) };
			},
		};
		const { uri, provider, stub, document } = await openFixture(source);
		const destination = vscode.Uri.file(uri.fsPath.replace('numeric.arxml', 'renamed.arxml'));
		const token = new vscode.CancellationTokenSource().token;
		const count = nodeId(document.text, 'Count');
		await stub.send({ type: 'edit', nodeId: count, field: 'value', value: '42' });
		await waitFor('the value edit', () => document.text.includes('<VALUE>42</VALUE>'));

		await provider.saveCustomDocumentAs(document, destination, token);
		assert.strictEqual(document.uri.toString(), destination.toString(), 'the document moved');
		assert.strictEqual(document.dirty, false);
		assert.ok(fs.readFileSync(destination.fsPath, 'utf8').includes('<VALUE>42</VALUE>'));
		assert.ok(releases > 0, 'the old index registration was released');
		assert.ok(registered.includes(destination.toString()), 'the destination is registered');
		assert.ok(stub.panel.title.includes('renamed.arxml'), 'the tab title moved');

		await stub.send({ type: 'edit', nodeId: count, field: 'value', value: '43' });
		await waitFor('the second edit', () => document.text.includes('<VALUE>43</VALUE>'));
		await provider.saveCustomDocument(document, token);
		assert.ok(fs.readFileSync(destination.fsPath, 'utf8').includes('<VALUE>43</VALUE>'));
	});

	test('an undo group from before a restore is refused', async () => {
		const { provider, stub, document } = await openFixture();
		const events: Array<vscode.CustomDocumentEditEvent<EcucDocument>> = [];
		const subscription = provider.onDidChangeCustomDocument((event) => {
			if ('undo' in event) {
				events.push(event);
			}
		});
		const original = document.text;
		const count = nodeId(original, 'Count');
		const token = new vscode.CancellationTokenSource().token;
		await stub.send({ type: 'edit', nodeId: count, field: 'value', value: '42' });
		await waitFor('the value edit', () => document.text.includes('<VALUE>42</VALUE>'));
		await provider.revertCustomDocument(document, token);
		const restored = document.text;
		assert.strictEqual(restored, original);
		await events.at(-1)!.undo!();
		assert.strictEqual(document.text, restored, 'a stale undo does not mutate the buffer');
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

	test('REC-02 a find without an open engine answers with a findResult error', async () => {
		const { stub } = await openFixture();
		const posted: Array<{ type?: string; requestId?: number; result?: unknown; error?: string }> = [];
		const webview = stub.panel.webview as unknown as {
			postMessage(message: unknown): PromiseLike<boolean>;
		};
		const original = webview.postMessage;
		webview.postMessage = (message: unknown) => {
			posted.push(message as { type?: string; requestId?: number; result?: unknown; error?: string });
			return original.call(webview, message);
		};
		try {
			await stub.send({
				type: 'find',
				requestId: 41,
				query: 'value',
				options: { caseSensitive: false, wholeWord: false, regex: false }
			});
			await waitFor('the unavailable engine find answer', () =>
				posted.some((message) => message.type === 'findResult' && message.requestId === 41)
			);
			const answer = posted.find(
				(message) => message.type === 'findResult' && message.requestId === 41
			);
			assert.ok(answer !== undefined);
			assert.strictEqual(
				answer.error,
				'Search is unavailable because the engine document is not open'
			);
			assert.deepStrictEqual(answer.result, { matches: [], total: 0, limited: false });
		} finally {
			webview.postMessage = original;
		}
	});

	test('REC-03 a find refused by a disposed panel resolves without an unhandled rejection', async () => {
		const { stub } = await openFixture();
		const webview = stub.panel.webview as unknown as {
			postMessage(message: { type?: string }): PromiseLike<boolean>;
		};
		const original = webview.postMessage;
		let attempts = 0;
		webview.postMessage = (message: { type?: string }) => {
			if (message !== null && typeof message === 'object' && message.type === 'findResult') {
				attempts += 1;
				return Promise.reject(new Error('The webview is disposed'));
			}
			return original.call(webview, message);
		};
		const unhandled: unknown[] = [];
		const onUnhandledRejection = (reason: unknown): void => {
			unhandled.push(reason);
		};
		process.on('unhandledRejection', onUnhandledRejection);
		try {
			await stub.send({
				type: 'find',
				requestId: 42,
				query: 'value',
				options: { caseSensitive: false, wholeWord: false, regex: false }
			});
			await waitFor('the disposed panel find attempt', () => attempts === 1);
			await sleep(50);
			assert.deepStrictEqual(unhandled, []);
			assert.strictEqual(attempts, 1, 'postFindError tries once and swallows the rejection');
		} finally {
			process.removeListener('unhandledRejection', onUnhandledRejection);
			webview.postMessage = original;
		}
	});

	test('REC-04 find answers are cached by revision and query until the document changes', async () => {
		const options = { caseSensitive: false, wholeWord: false, regex: false };
		const searches: Array<{ query: string; options: unknown }> = [];
		let rowsRead = 0;
		const engine = {
			openDocument: async () => 60,
			closeDocument: async () => undefined,
			documentRows: async () => {
				rowsRead += 1;
				return [];
			},
			searchDocument: async (_docId: number, query: string, opts: unknown) => {
				searches.push({ query, options: opts });
				return {
					matches: [{ rowId: 'row-1', field: 'value', start: 0, end: 1, replaceable: true }],
					total: 1,
					limited: false
				};
			}
		} as unknown as CoreEngine;
		const { stub, document } = await openFixture(undefined, undefined, engine);
		const answer = (requestId: number) =>
			stub.posted.find(
				(message) =>
					(message as { type?: string; requestId?: number }).type === 'findResult' &&
					(message as { requestId?: number }).requestId === requestId
			) as { result: { revision?: number; partial?: boolean; total: number } } | undefined;
		try {
			await waitFor('the engine rows read', () => rowsRead === 1);
			await stub.send({ type: 'find', requestId: 1, query: 'alpha', options });
			await waitFor('the first findResult', () => answer(1) !== undefined);
			assert.strictEqual(answer(1)!.result.revision, document.version);
			assert.strictEqual(answer(1)!.result.partial, undefined);
			assert.strictEqual(searches.length, 1);

			await stub.send({ type: 'find', requestId: 2, query: 'alpha', options });
			await waitFor('the repeat findResult', () => answer(2) !== undefined);
			assert.strictEqual(searches.length, 1, 'an identical query is served from the host cache');
			assert.deepStrictEqual(answer(2)!.result, answer(1)!.result);

			await stub.send({ type: 'find', requestId: 3, query: 'beta', options });
			await waitFor('the changed-query findResult', () => answer(3) !== undefined);
			assert.strictEqual(searches.length, 2, 'a different query scans the engine');

			await stub.send({
				type: 'find',
				requestId: 4,
				query: 'alpha',
				options: { ...options, caseSensitive: true }
			});
			await waitFor('the changed-options findResult', () => answer(4) !== undefined);
			assert.strictEqual(searches.length, 3, 'different options scan the engine');

			document.applyEdits([{ start: 0, end: 0, text: ' ' }]);
			assert.ok(document.version > answer(1)!.result.revision!, 'the edit advanced the document version');
			await stub.send({ type: 'find', requestId: 5, query: 'alpha', options });
			await waitFor('the post-edit findResult', () => answer(5) !== undefined);
			assert.strictEqual(searches.length, 4, 'a document version change drops the cache');
			assert.strictEqual(answer(5)!.result.revision, document.version);
		} finally {
			stub.dispose();
		}
	});

	test('REC-05 find answers while rows stream are partial and never cached as final', async () => {
		const options = { caseSensitive: false, wholeWord: false, regex: false };
		const searches: Array<{ query: string; options: unknown }> = [];
		let rowsRead = 0;
		let resolveRows: (() => void) | undefined;
		let onChunk: ((chunk: { rows: never[]; last: boolean; total?: number }) => void) | undefined;
		const engine = {
			openDocument: async () => 61,
			closeDocument: async () => undefined,
			documentRows: (
				_docId: number,
				_options: unknown,
				chunk: (value: { rows: never[]; last: boolean; total?: number }) => void
			) => {
				rowsRead += 1;
				onChunk = chunk;
				return new Promise<never[]>((resolve) => {
					resolveRows = () => resolve([]);
				});
			},
			searchDocument: async (_docId: number, query: string, opts: unknown) => {
				searches.push({ query, options: opts });
				return { matches: [], total: 0, limited: false };
			}
		} as unknown as CoreEngine;
		const { stub, document } = await openFixture(undefined, undefined, engine);
		const answer = (requestId: number) =>
			stub.posted.find(
				(message) =>
					(message as { type?: string; requestId?: number }).type === 'findResult' &&
					(message as { requestId?: number }).requestId === requestId
			) as { result: { revision?: number; partial?: boolean } } | undefined;
		try {
			await waitFor('the row stream to start', () => rowsRead === 1);
			await stub.send({ type: 'find', requestId: 1, query: 'alpha', options });
			await waitFor('the streaming findResult', () => answer(1) !== undefined);
			assert.strictEqual(answer(1)!.result.partial, true);
			assert.strictEqual(answer(1)!.result.revision, document.version);

			await stub.send({ type: 'find', requestId: 2, query: 'alpha', options });
			await waitFor('the second streaming findResult', () => answer(2) !== undefined);
			assert.strictEqual(searches.length, 2, 'a partial answer is not cached');

			onChunk!({ rows: [], last: true, total: 0 });
			resolveRows!();
			await sleep(30);

			await stub.send({ type: 'find', requestId: 3, query: 'alpha', options });
			await waitFor('the settled findResult', () => answer(3) !== undefined);
			assert.strictEqual(answer(3)!.result.partial, undefined);
			assert.strictEqual(answer(3)!.result.revision, document.version);
			assert.strictEqual(searches.length, 3, 'the completed stream scans once more');

			await stub.send({ type: 'find', requestId: 4, query: 'alpha', options });
			await waitFor('the cached final findResult', () => answer(4) !== undefined);
			assert.strictEqual(searches.length, 3, 'a final answer is cached');
		} finally {
			stub.dispose();
		}
	});

	test('REC-06 disposing the panel during an in-flight engine open closes the produced document once', async () => {
		let resolveOpen: ((docId: number) => void) | undefined;
		let openCalls = 0;
		const closed: number[] = [];
		const rowsRead: number[] = [];
		const engine = {
			openDocument: () => {
				openCalls += 1;
				if (openCalls === 1) {
					return new Promise<number>((resolve) => {
						resolveOpen = resolve;
					});
				}
				return Promise.resolve(10 + openCalls);
			},
			closeDocument: async (docId: number) => {
				closed.push(docId);
			},
			documentRows: async (docId: number) => {
				rowsRead.push(docId);
				return [];
			}
		} as unknown as CoreEngine;
		const { stub } = await openFixture(undefined, undefined, engine);
		await waitFor('the engine open to start', () => openCalls === 1);
		assert.ok(resolveOpen !== undefined);
		stub.dispose();
		resolveOpen(7);
		await waitFor('the late open id to close', () => closed.length === 1);
		await sleep(25);
		assert.deepStrictEqual(closed, [7], 'the id produced after disposal is closed exactly once');
		assert.deepStrictEqual(rowsRead, [], 'the disposed panel never reads engine rows');
	});

	test('REC-07 disposing the document releases its engine document and leaves no duplicate close', async () => {
		const closed: number[] = [];
		const rowsRead: number[] = [];
		let nextId = 20;
		const engine = {
			openDocument: async () => nextId++,
			closeDocument: async (docId: number) => {
				closed.push(docId);
			},
			documentRows: async (docId: number) => {
				rowsRead.push(docId);
				return [];
			}
		} as unknown as CoreEngine;
		const { stub, document } = await openFixture(undefined, undefined, engine);
		await waitFor('the engine document to open', () => rowsRead.includes(20));
		document.dispose();
		await waitFor('the document disposal to close its engine document', () => closed.includes(20));
		stub.dispose();
		await sleep(25);
		assert.deepStrictEqual(closed, [20], 'the panel and document disposal close the id once');
	});

	test('REC-08 disposing the panel releases the engine id and a reopen gets a fresh id', async () => {
		const closed: number[] = [];
		const rowsRead: number[] = [];
		let nextId = 30;
		const engine = {
			openDocument: async () => nextId++,
			closeDocument: async (docId: number) => {
				closed.push(docId);
			},
			documentRows: async (docId: number) => {
				rowsRead.push(docId);
				return [];
			}
		} as unknown as CoreEngine;
		const { provider, stub, document } = await openFixture(undefined, undefined, engine);
		await waitFor('the first engine document', () => rowsRead.includes(30));
		stub.dispose();
		await waitFor('the panel to close its engine document', () => closed.includes(30));

		const reopened = stubPanel();
		provider.resolveCustomEditor(document, reopened.panel, new vscode.CancellationTokenSource().token);
		await waitFor('the reopened engine document', () => rowsRead.includes(31));
		assert.deepStrictEqual(closed, [30], 'the released id is not closed again');
		reopened.dispose();
		await waitFor('the reopened engine document to close', () => closed.includes(31));
		assert.deepStrictEqual(closed, [30, 31]);
	});

	test('REC-09 opening a document restarts a failed engine once and retries', async () => {
		let state: 'failed' | 'running' = 'failed';
		let restarts = 0;
		const transitions: string[] = [];
		const rowsRead: number[] = [];
		const engine = {
			openDocument: async () => {
				if (state === 'failed') {
					throw new EngineError('The Rust engine is unavailable after 5 attempts: exited', 'unavailable');
				}
				return 41;
			},
			closeDocument: async () => undefined,
			documentRows: async (docId: number) => {
				rowsRead.push(docId);
				return [];
			},
			health: async () => ({ state }),
			restart: async () => {
				restarts += 1;
				transitions.push('restarting');
				state = 'running';
				transitions.push('running');
			}
		} as unknown as CoreEngine;
		await openFixture(undefined, undefined, engine);
		await waitFor('the retried engine open', () => rowsRead.includes(41));
		assert.strictEqual(restarts, 1, 'the unavailable open retries after one restart');
		assert.deepStrictEqual(transitions, ['restarting', 'running']);
	});

	test('REC-10 the panel Reload action restarts a failed engine before reopening', async () => {
		let state: 'running' | 'failed' = 'running';
		let nextId = 50;
		let restarts = 0;
		let cleared = false;
		const events: string[] = [];
		const rowsRead: number[] = [];
		const engine = {
			openDocument: async () => nextId++,
			searchDocument: async () => {
				throw new EngineError('engine exited (1, crash)', 'exited');
			},
			quarantineFor: (uri: string) => ({ uri, reason: 'engine exited (1, crash)' }),
			clearQuarantine: () => {
				cleared = true;
			},
			closeDocument: async () => undefined,
			documentRows: async (docId: number) => {
				rowsRead.push(docId);
				return [];
			},
			health: async () => ({ state }),
			restart: async () => {
				restarts += 1;
				events.push('restarting');
				state = 'running';
				events.push('ready');
			}
		} as unknown as CoreEngine;
		const savedWarning = warningApi.showWarningMessage;
		warningApi.showWarningMessage = (async () => {
			state = 'failed';
			return 'Reload';
		}) as typeof vscode.window.showWarningMessage;
		try {
			const { stub } = await openFixture(undefined, undefined, engine);
			await waitFor('the first engine document', () => rowsRead.includes(50));
			await stub.send({
				type: 'find',
				requestId: 1,
				query: 'Count',
				options: { caseSensitive: false, wholeWord: false, regex: false }
			});
			await waitFor('the reloaded engine document', () => rowsRead.includes(51));
			assert.strictEqual(cleared, true, 'the Reload action clears the quarantine');
			assert.strictEqual(restarts, 1, 'the failed state restarts before reopening');
			assert.deepStrictEqual(events, ['restarting', 'ready']);
		} finally {
			warningApi.showWarningMessage = savedWarning;
		}
	});

	test('REC-11 an index notify refreshes only changed selected details and repaints no rows', async () => {
		let listener: (() => void) | undefined;
		const refs: string[] = [];
		let definition: DefinitionInfo = {
			kind: 'ECUC-MODULE-DEF',
			type: 'Module',
			file: 'file:///module-def.arxml',
			fileName: 'module-def.arxml'
		};
		const source: DefinitionSource = {
			subscribe: (next) => {
				listener = next;
				return { dispose: () => (listener = undefined) };
			},
			definitionDetailsAsync: async (definitionRef) => {
				refs.push(definitionRef);
				return { definition };
			}
		};
		const { stub, document } = await openFixture(source);
		try {
			const row = buildRows(scanEcucValues(document.text)).rows.find(
				(candidate) => candidate.definitionRef !== '' && candidate.definitionRef !== undefined
			);
			assert.ok(row !== undefined, 'the fixture has a row with a definition reference');
			await stub.send({ type: 'select', nodeId: row.id });
			await sleep(30);
			assert.ok(listener !== undefined, 'the provider subscribed to the index');
			stub.posted.length = 0;

			listener!();
			await sleep(50);
			assert.deepStrictEqual(stub.posted, [], 'unchanged details post nothing');

			definition = { ...definition, type: 'ChangedModule' };
			listener!();
			await waitFor('the details message', () =>
				stub.posted.some((message) => (message as { type?: string }).type === 'details')
			);
			assert.strictEqual(
				stub.posted.some((message) => {
					const type = (message as { type?: string }).type;
					return type === 'document' || type === 'documentRows';
				}),
				false,
				'no row or document message is posted'
			);
			const messages = stub.posted.filter(
				(message) => (message as { type?: string }).type === 'details'
			) as Array<{ nodeId: string; definition?: DefinitionInfo }>;
			assert.strictEqual(messages.length, 1);
			assert.strictEqual(messages[0].nodeId, row.id);
			assert.strictEqual(messages[0].definition?.type, 'ChangedModule');
			assert.ok(refs.includes(row.definitionRef!));

			stub.posted.length = 0;
			listener!();
			await sleep(50);
			assert.deepStrictEqual(stub.posted, [], 'an unchanged follow-up posts nothing');
		} finally {
			stub.dispose();
		}
	});
});
