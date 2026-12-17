/**
 * Open-close-reopen lifecycle against the real engine: closing a panel while its
 * engine document is still opening must not leak that document, and the next
 * fixture must answer rows, search and engine status.
 */
import * as assert from 'assert';
import * as fs from 'fs';
import * as vscode from 'vscode';

import { EcucCustomEditorProvider } from '../../host/ecucCustomEditorProvider';
import type { CoreEngine } from '../../host/engine/coreEngine';
import { enginePath, resolveEngine } from '../../host/engine/engineLoader';
import { openEditor } from './customEditorHarness';
import { fixtureUri, repoRoot, sleep } from './testUtils';

interface StubMessage {
	type?: string;
	rows?: unknown[];
	last?: boolean;
	requestId?: number;
	error?: string;
	result?: { matches?: unknown[] };
}

interface StubPanel {
	panel: vscode.WebviewPanel;
	messages: StubMessage[];
	send(message: unknown): Promise<void>;
	dispose(): void;
}

function stubPanel(): StubPanel {
	const messages: StubMessage[] = [];
	const listeners: Array<(message: unknown) => void> = [];
	const disposeListeners: Array<() => void> = [];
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
				messages.push(message as StubMessage);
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
		dispose: () => {
			for (const listener of disposeListeners.splice(0)) {
				listener();
			}
		},
	};
}

async function waitFor(
	what: string,
	predicate: () => boolean | Promise<boolean>,
	timeoutMs = 10_000
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await predicate()) {
			return;
		}
		await sleep(25);
	}
	assert.fail(`timed out waiting for ${what}`);
}

suite('ARXML Scope open close reopen', () => {
	test('REC-32 closing during boot then opening another fixture leaves the engine usable', async () => {
		assert.ok(fs.existsSync(enginePath(repoRoot)), 'run npm run engine:build before the suite');
		const engine: CoreEngine = await resolveEngine(repoRoot);
		try {
			const provider = new EcucCustomEditorProvider(
				undefined,
				vscode.Uri.file(repoRoot),
				undefined,
				engine
			);

			const first = stubPanel();
			await openEditor(provider, fixtureUri('editor/render.arxml'), first.panel);
			first.dispose();

			const second = stubPanel();
			const reopened = await openEditor(provider, fixtureUri('editor/navigation.arxml'), second.panel);

			await waitFor(
				'the disposed panel to release its engine document',
				async () => (await engine.health?.())?.openDocuments === 1
			);
			await second.send({ type: 'ready' });
			await waitFor(
				'the second fixture rows',
				() =>
					second.messages.some(
						(message) => message.type === 'documentRows' && (message.rows?.length ?? 0) > 0
					)
			);

			await second.send({
				type: 'find',
				requestId: 91,
				query: 'Dup',
				options: { caseSensitive: false, wholeWord: false, regex: false }
			});
			await waitFor('the second fixture find result', () =>
				second.messages.some((message) => message.type === 'findResult' && message.requestId === 91)
			);
			const found = second.messages.find(
				(message) => message.type === 'findResult' && message.requestId === 91
			);
			assert.ok(found !== undefined);
			assert.strictEqual(found.error, undefined, 'the engine answered the find request');
			assert.ok((found.result?.matches?.length ?? 0) > 0, 'the second fixture matches search');

			const status = await engine.health!();
			assert.strictEqual(status.state, 'running', 'the engine status is healthy');
			assert.strictEqual(status.openDocuments, 1, 'only the second fixture holds a document');
			assert.ok(reopened.getText().includes('NavMod'), 'the second buffer is the opened fixture');

			second.dispose();
			await waitFor(
				'the second fixture to close its engine document',
				async () => (await engine.health?.())?.openDocuments === 0
			);
		} finally {
			engine.dispose();
		}
	});
});
