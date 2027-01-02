/**
 * Incremental diff refresh: only the edited side's engine document moves.
 * A fake webview panel lets the test deliver copy/reload messages directly to
 * the panel's closure while the real engine runs.
 */
import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

import { fixtureText } from '../core/modelTestUtils';
import { DiffPanel, deriveTextEdit } from '../../host/diffPanel';
import type {
	CoreEngine,
	EngineTextChange
} from '../../host/engine/coreEngine';
import { resolveEngine } from '../../host/engine/engineLoader';
import { repoRoot, sleep } from './testUtils';

type EngineCall =
	| { op: 'open'; uri: string; docId: number }
	| { op: 'update'; docId: number; edits: readonly EngineTextChange[] }
	| { op: 'close'; docId: number }
	| { op: 'diff' }
	| { op: 'patch' };

interface EngineControl {
	failNextUpdate?: boolean;
	undefinedNextUpdate?: boolean;
	fullReparseNextUpdate?: boolean;
	updateGate?: Promise<void>;
}

function spiedEngine(engine: CoreEngine, calls: EngineCall[], control: EngineControl = {}): CoreEngine {
	return new Proxy(engine, {
		get(target, prop) {
			if (prop === 'openDocument') {
				return async (...args: Parameters<CoreEngine['openDocument']>) => {
					const docId = await target.openDocument(...args);
					calls.push({ op: 'open', uri: args[0], docId });
					return docId;
				};
			}
			if (prop === 'updateDocument') {
				return async (...args: Parameters<CoreEngine['updateDocument']>) => {
					const [docId, edits] = args;
					calls.push({ op: 'update', docId, edits });
					if (control.failNextUpdate) {
						control.failNextUpdate = false;
						throw new Error('simulated update failure');
					}
					if (control.undefinedNextUpdate) {
						control.undefinedNextUpdate = false;
						return undefined;
					}
					if (control.updateGate) {
						const gate = control.updateGate;
						control.updateGate = undefined;
						await gate;
					}
					const answered = await target.updateDocument(...args);
					if (control.fullReparseNextUpdate) {
						control.fullReparseNextUpdate = false;
						return answered === undefined
							? undefined
							: { ...answered, reparse: 'full' as const, reparseReason: 'test-full' };
					}
					return answered;
				};
			}
			if (prop === 'closeDocument') {
				return async (...args: Parameters<CoreEngine['closeDocument']>) => {
					calls.push({ op: 'close', docId: args[0] });
					return target.closeDocument(...args);
				};
			}
			if (prop === 'computeDiff') {
				return async (...args: Parameters<CoreEngine['computeDiff']>) => {
					calls.push({ op: 'diff' });
					return target.computeDiff(...args);
				};
			}
			if (prop === 'patchDiff') {
				return async (...args: Parameters<CoreEngine['patchDiff']>) => {
					calls.push({ op: 'patch' });
					return target.patchDiff(...args);
				};
			}
			const value = Reflect.get(target, prop, target);
			return typeof value === 'function'
				? (value as (...args: unknown[]) => unknown).bind(target)
				: value;
		}
	}) as CoreEngine;
}

interface FakePanel {
	panel: vscode.WebviewPanel;
	messages: Array<Record<string, unknown>>;
	receive(message: unknown): void;
	dispose(): void;
}

interface FakePanelHarness {
	created: FakePanel[];
	restore(): void;
}

function installFakePanels(): FakePanelHarness {
	const window = vscode.window as unknown as Record<string, unknown>;
	const original = vscode.window.createWebviewPanel;
	const created: FakePanel[] = [];
	window.createWebviewPanel = () => {
		const messages: Array<Record<string, unknown>> = [];
		const messageListeners: Array<(message: unknown) => unknown> = [];
		const disposeListeners: Array<() => unknown> = [];
		let disposed = false;
		const webview = {
			cspSource: 'https://webview.test',
			html: '',
			options: {},
			postMessage: async (message: Record<string, unknown>) => {
				messages.push(message);
				return true;
			},
			onDidReceiveMessage: (listener: (message: unknown) => unknown) => {
				messageListeners.push(listener);
				return { dispose: () => undefined };
			},
			asWebviewUri: (uri: vscode.Uri) => uri
		};
		const panel = {
			webview,
			onDidChangeViewState: () => ({ dispose: () => undefined }),
			onDidDispose: (listener: () => unknown) => {
				disposeListeners.push(listener);
				return { dispose: () => undefined };
			}
		};
		const entry: FakePanel = {
			panel: panel as unknown as vscode.WebviewPanel,
			messages,
			receive: (message: unknown) => {
				if (!disposed) {
					for (const listener of messageListeners) {
						void listener(message);
					}
				}
			},
			dispose: () => {
				if (disposed) {
					return;
				}
				disposed = true;
				for (const listener of disposeListeners) {
					void listener();
				}
			}
		};
		created.push(entry);
		return entry.panel;
	};
	return {
		created,
		restore: () => {
			window.createWebviewPanel = original;
		}
	};
}

function scratchPair(): { dir: string; left: vscode.Uri; right: vscode.Uri } {
	const folder = vscode.workspace.workspaceFolders?.[0];
	assert.ok(folder, 'the test host has a workspace folder');
	const dir = fs.mkdtempSync(path.join(folder.uri.fsPath, 'arxml-diff-refresh-'));
	const leftFile = path.join(dir, 'left.arxml');
	const rightFile = path.join(dir, 'right.arxml');
	fs.writeFileSync(leftFile, fixtureText('diff/left.arxml'), 'utf8');
	fs.writeFileSync(rightFile, fixtureText('diff/right.arxml'), 'utf8');
	return { dir, left: vscode.Uri.file(leftFile), right: vscode.Uri.file(rightFile) };
}

function removeScratch(dir: string): void {
	fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

async function waitFor(what: string, predicate: () => boolean, timeoutMs = 8000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) {
			return;
		}
		await sleep(20);
	}
	assert.fail(`timed out waiting for ${what}`);
}

function extensionContext(): vscode.ExtensionContext {
	const extension = vscode.extensions.getExtension('deviousprophet.vscode-arxml-scope');
	assert.ok(extension, 'the extension contribution is present');
	return { extensionUri: extension.extensionUri } as vscode.ExtensionContext;
}

interface OpenPanel {
	panel: FakePanel;
	leftDocId: number;
	rightDocId: number;
}

async function openDiff(
	left: vscode.Uri,
	right: vscode.Uri,
	engine: CoreEngine,
	calls: EngineCall[],
	options?: { bufferSideLimitBytes?: number }
): Promise<OpenPanel> {
	const harness = installFakePanels();
	try {
		const shown = await DiffPanel.open(extensionContext(), left, right, engine, options);
		assert.strictEqual(shown, true, 'the diff panel opened');
		assert.strictEqual(harness.created.length, 1, 'one panel was created');
		const panel = harness.created[0];
		const leftDocId = calls.find((call) => call.op === 'open' && call.uri === left.toString());
		const rightDocId = calls.find((call) => call.op === 'open' && call.uri === right.toString());
		assert.ok(leftDocId?.op === 'open' && rightDocId?.op === 'open', 'both sides opened once');
		return { panel, leftDocId: leftDocId.docId, rightDocId: rightDocId.docId };
	} finally {
		harness.restore();
	}
}

async function replaceInDocument(uri: vscode.Uri, from: string, to: string): Promise<void> {
	const document = await vscode.workspace.openTextDocument(uri);
	const at = document.getText().indexOf(from);
	assert.ok(at >= 0, `the document has ${from}`);
	const edit = new vscode.WorkspaceEdit();
	edit.replace(
		uri,
		new vscode.Range(document.positionAt(at), document.positionAt(at + from.length)),
		to
	);
	assert.ok(await vscode.workspace.applyEdit(edit), 'the edit applied');
}

function documentHasValue(value: string): boolean {
	return (
		DiffPanel.currentDocument()?.rows.some(
			(row) => row.left?.value === value || row.right?.value === value
		) ?? false
	);
}

suite('diff refresh incremental parse', function () {
	this.timeout(30_000);
	let engine: CoreEngine;

	suiteSetup(async () => {
		engine = await resolveEngine(repoRoot);
	});

	suiteTeardown(() => {
		engine.dispose();
	});

	test('deriveTextEdit returns one contiguous UTF-16 edit and never splits a surrogate pair', () => {
		assert.strictEqual(deriveTextEdit('same', 'same'), undefined);
		assert.deepStrictEqual(deriveTextEdit('abcdef', 'abXYef'), {
			start: 2,
			end: 4,
			text: 'XY'
		});
		assert.deepStrictEqual(deriveTextEdit('abc', 'abXYc'), { start: 2, end: 2, text: 'XY' });
		assert.deepStrictEqual(deriveTextEdit('abXYc', 'abc'), { start: 2, end: 4, text: '' });
		const smile = deriveTextEdit('a😀b', 'a😁b');
		assert.deepStrictEqual(smile, { start: 1, end: 3, text: '😁' });
	});

	test('one-side edit updates that engine doc only, posts the fresh diff and closes ids on dispose', async () => {
		const { dir, left, right } = scratchPair();
		const calls: EngineCall[] = [];
		const spied = spiedEngine(engine, calls);
		let opened: OpenPanel | undefined;
		try {
			opened = await openDiff(left, right, spied, calls);
			calls.length = 0;
			await replaceInDocument(left, '<VALUE>10</VALUE>', '<VALUE>12</VALUE>');
			await waitFor('the refreshed diff document', () => documentHasValue('12'));
			const updates = calls.filter((call) => call.op === 'update');
			assert.strictEqual(updates.length, 1, 'one incremental update');
			assert.strictEqual(updates[0].op, 'update');
			assert.strictEqual(updates[0].docId, opened.leftDocId, 'left engine doc updated');
			const previousText = fixtureText('diff/left.arxml');
			const literal = '<VALUE>10</VALUE>';
			const at = previousText.indexOf(literal) + literal.indexOf('0');
			assert.ok(at >= 0, 'the fixture has the edited literal');
			assert.deepStrictEqual(updates[0].edits, [
				{ start: at, end: at + 1, text: '2' }
			]);
			assert.strictEqual(
				calls.filter((call) => call.op === 'open').length,
				0,
				'neither side is reopened on a normal edit'
			);
			assert.strictEqual(
				calls.filter((call) => call.op === 'close').length,
				0,
				'nothing is closed during the refresh'
			);
			assert.strictEqual(calls.filter((call) => call.op === 'diff').length, 1, 'one recompute');

			opened.panel.dispose();
			await waitFor(
				'the panel dispose close calls',
				() =>
					calls.some((call) => call.op === 'close' && call.docId === opened!.leftDocId) &&
					calls.some((call) => call.op === 'close' && call.docId === opened!.rightDocId)
			);
		} finally {
			opened?.panel.dispose();
			removeScratch(dir);
		}
	});

	test('both sides edited inside one debounce coalesce to one update per side', async () => {
		const { dir, left, right } = scratchPair();
		const calls: EngineCall[] = [];
		const spied = spiedEngine(engine, calls);
		let opened: OpenPanel | undefined;
		try {
			opened = await openDiff(left, right, spied, calls);
			calls.length = 0;
			await replaceInDocument(left, '<VALUE>10</VALUE>', '<VALUE>12</VALUE>');
			await replaceInDocument(right, '<VALUE>11</VALUE>', '<VALUE>13</VALUE>');
			await waitFor('the coalesced diff', () => documentHasValue('12') && documentHasValue('13'));
			await sleep(50);
			const updates = calls.filter((call) => call.op === 'update');
			assert.strictEqual(updates.length, 2, 'one update per changed side');
			assert.deepStrictEqual(
				updates.map((call) => call.op === 'update' && call.docId).sort(),
				[opened.leftDocId, opened.rightDocId].sort(),
				'each side received its own update'
			);
			assert.strictEqual(calls.filter((call) => call.op === 'open').length, 0);
			assert.strictEqual(calls.filter((call) => call.op === 'diff').length, 1, 'one shared recompute');
		} finally {
			opened?.panel.dispose();
			removeScratch(dir);
		}
	});

	test('an update failure reopens only the affected side', async () => {
		const { dir, left, right } = scratchPair();
		const calls: EngineCall[] = [];
		const control: EngineControl = { failNextUpdate: true };
		const spied = spiedEngine(engine, calls, control);
		let opened: OpenPanel | undefined;
		try {
			opened = await openDiff(left, right, spied, calls);
			calls.length = 0;
			await replaceInDocument(left, '<VALUE>10</VALUE>', '<VALUE>12</VALUE>');
			await waitFor('the fallback refreshed diff', () => documentHasValue('12'));
			const updates = calls.filter((call) => call.op === 'update');
			assert.strictEqual(updates.length, 1, 'the failed update was attempted once');
			const opens = calls.filter((call) => call.op === 'open');
			assert.strictEqual(opens.length, 1, 'only the affected side reopened');
			assert.strictEqual(opens[0].op === 'open' && opens[0].uri, left.toString());
			const closed = calls.filter((call) => call.op === 'close');
			assert.deepStrictEqual(
				closed.map((call) => call.op === 'close' && call.docId),
				[opened.leftDocId],
				'the old left doc closed; the right side stayed untouched'
			);
			assert.strictEqual(calls.filter((call) => call.op === 'diff').length, 1);
		} finally {
			opened?.panel.dispose();
			removeScratch(dir);
		}
	});

	test('an undefined update answer reopens only the affected side', async () => {
		const { dir, left, right } = scratchPair();
		const calls: EngineCall[] = [];
		const control: EngineControl = { undefinedNextUpdate: true };
		const spied = spiedEngine(engine, calls, control);
		let opened: OpenPanel | undefined;
		try {
			opened = await openDiff(left, right, spied, calls);
			calls.length = 0;
			await replaceInDocument(left, '<VALUE>10</VALUE>', '<VALUE>12</VALUE>');
			await waitFor('the fallback refreshed diff', () => documentHasValue('12'));
			assert.strictEqual(calls.filter((call) => call.op === 'update').length, 1);
			const opens = calls.filter((call) => call.op === 'open');
			assert.strictEqual(opens.length, 1, 'the affected side reopened');
			assert.strictEqual(opens[0].op === 'open' && opens[0].uri, left.toString());
			assert.deepStrictEqual(
				calls
					.filter((call) => call.op === 'close')
					.map((call) => call.op === 'close' && call.docId),
				[opened.leftDocId]
			);
			assert.strictEqual(calls.filter((call) => call.op === 'diff').length, 1);
		} finally {
			opened?.panel.dispose();
			removeScratch(dir);
		}
	});

	test('a full reparse answer keeps the side doc id and refreshes the diff', async () => {
		const { dir, left, right } = scratchPair();
		const calls: EngineCall[] = [];
		const control: EngineControl = { fullReparseNextUpdate: true };
		const spied = spiedEngine(engine, calls, control);
		let opened: OpenPanel | undefined;
		try {
			opened = await openDiff(left, right, spied, calls);
			calls.length = 0;
			await replaceInDocument(left, '<VALUE>10</VALUE>', '<VALUE>12</VALUE>');
			await waitFor('the full-reparse refreshed diff', () => documentHasValue('12'));
			assert.strictEqual(calls.filter((call) => call.op === 'update').length, 1);
			assert.strictEqual(calls.filter((call) => call.op === 'open').length, 0, 'no side reopens');
			assert.strictEqual(calls.filter((call) => call.op === 'close').length, 0, 'doc ids stay');
			assert.strictEqual(calls.filter((call) => call.op === 'diff').length, 1);
		} finally {
			opened?.panel.dispose();
			removeScratch(dir);
		}
	});

	test('a stale refresh does not post or desync the newer edit', async () => {
		const { dir, left, right } = scratchPair();
		const calls: EngineCall[] = [];
		let release!: () => void;
		const control: EngineControl = {
			updateGate: new Promise<void>((resolve) => {
				release = resolve;
			})
		};
		const spied = spiedEngine(engine, calls, control);
		let opened: OpenPanel | undefined;
		try {
			opened = await openDiff(left, right, spied, calls);
			calls.length = 0;
			await replaceInDocument(left, '<VALUE>10</VALUE>', '<VALUE>12</VALUE>');
			await waitFor('the held update', () => calls.some((call) => call.op === 'update'));
			await replaceInDocument(left, '<VALUE>12</VALUE>', '<VALUE>14</VALUE>');
			// Let the second debounce fire while the first update is still in flight.
			await sleep(260);
			release();
			await waitFor('the final refreshed diff', () => documentHasValue('14'));
			const updates = calls.filter((call) => call.op === 'update');
			assert.strictEqual(updates.length, 2, 'the newer pass rebased on the applied edit');
			assert.strictEqual(updates[0].op === 'update' && updates[0].edits[0].text, '2');
			assert.strictEqual(updates[1].op === 'update' && updates[1].edits[0].text, '4');
			assert.strictEqual(
				calls.filter((call) => call.op === 'diff').length,
				1,
				'only the fresh generation posted a diff'
			);
			assert.strictEqual(calls.filter((call) => call.op === 'open').length, 0);
		} finally {
			control.updateGate = undefined;
			opened?.panel.dispose();
			removeScratch(dir);
		}
	});

	test('copy patches through updateDocument and patchDiff without a rebuild', async () => {
		const { dir, left, right } = scratchPair();
		const calls: EngineCall[] = [];
		const spied = spiedEngine(engine, calls);
		let opened: OpenPanel | undefined;
		try {
			opened = await openDiff(left, right, spied, calls);
			const document = DiffPanel.currentDocument();
			const row = document?.rows.find(
				(candidate) =>
					candidate.kind === 'parameter' &&
					candidate.left !== undefined &&
					candidate.right !== undefined &&
					candidate.left.value !== candidate.right.value
			);
			assert.ok(row, 'the fixture has a paired changed row');
			calls.length = 0;
			opened.panel.receive({ type: 'mergeMode', enabled: true });
			opened.panel.receive({ type: 'copy', side: 'left', key: row.key });
			await waitFor(
				'the copy patch',
				() => opened!.panel.messages.some((message) => message.type === 'documentPatch')
			);
			await waitFor(
				'the copy acknowledgement',
				() => opened!.panel.messages.some((message) => message.type === 'copyResult')
			);
			assert.strictEqual(calls.filter((call) => call.op === 'update').length, 1, 'one copy update');
			assert.strictEqual(calls.filter((call) => call.op === 'patch').length, 1, 'one diff patch');
			assert.strictEqual(calls.filter((call) => call.op === 'diff').length, 0, 'no rebuild');
			assert.strictEqual(calls.filter((call) => call.op === 'open').length, 0);
			const result = opened.panel.messages.find((message) => message.type === 'copyResult');
			assert.strictEqual(result?.ok, true);
		} finally {
			opened?.panel.dispose();
			removeScratch(dir);
		}
	});

	test('a large buffer reload reopens only the reloaded side', async () => {
		const { dir, left, right } = scratchPair();
		const calls: EngineCall[] = [];
		const spied = spiedEngine(engine, calls);
		let opened: OpenPanel | undefined;
		try {
			opened = await openDiff(left, right, spied, calls, { bufferSideLimitBytes: 1 });
			calls.length = 0;
			// Replace the buffer-side file with text sharing almost nothing with the old one.
			const replacement = fixtureText('diff/right.arxml');
			fs.writeFileSync(left.fsPath, replacement, 'utf8');
			opened.panel.receive({ type: 'reload' });
			await waitFor(
				'the reloaded diff',
				() => calls.some((call) => call.op === 'diff') && documentHasValue('false')
			);
			assert.strictEqual(calls.filter((call) => call.op === 'update').length, 0, 'full reload reopens');
			const opens = calls.filter((call) => call.op === 'open');
			assert.strictEqual(opens.length, 1);
			assert.strictEqual(opens[0].op === 'open' && opens[0].uri, left.toString());
			assert.deepStrictEqual(
				calls
					.filter((call) => call.op === 'close')
					.map((call) => call.op === 'close' && call.docId),
				[opened.leftDocId]
			);
		} finally {
			opened?.panel.dispose();
			removeScratch(dir);
		}
	});
});
