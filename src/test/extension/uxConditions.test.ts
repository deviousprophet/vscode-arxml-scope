/**
 * The Conditions tab's provider wiring: entries pushed from the host, one
 * draft at a time, persistence and row re-push.
 *
 * The retired DOM page suite was removed with the legacy renderer; component
 * behaviour lives in `src/test/webview/components/conditionsPanel.test.ts`.
 */
import * as assert from 'assert';
import * as vscode from 'vscode';
import type { ConditionEntry } from '../../core/ecuc/conditionEntry';
import { EcucEditorProvider } from '../../host/ecucEditorProvider';
import { ConditionValueStore } from '../../host/conditionValues';
import { fixtureUri } from '../extension/testUtils';

const FIXTURE = 'editor/render.arxml';

suite('conditions provider wiring (design §5)', () => {
	interface StubMessage {
		type?: string;
		message?: string;
		kind?: string;
		scope?: string;
		entries?: unknown;
		document?: { rows?: Array<{ label: string; disabled?: boolean; disabledBy?: string }> };
	}

	function stubPanel(): {
		panel: vscode.WebviewPanel;
		messages: StubMessage[];
		send(message: unknown): void;
		dispose(): void;
	} {
		const messages: StubMessage[] = [];
		let listener: ((message: unknown) => void) | undefined;
		const disposeListeners: Array<() => void> = [];
		const webview = {
			options: {} as vscode.WebviewOptions,
			html: '',
			cspSource: 'https://webview.test',
			asWebviewUri: (uri: vscode.Uri) => uri,
			onDidReceiveMessage: (next: (message: unknown) => void) => {
				listener = next;
				return new vscode.Disposable(() => undefined);
			},
			postMessage: (message: unknown) => {
				messages.push(message as StubMessage);
				return Promise.resolve(true);
			},
		};
		const panel = {
			webview,
			reveal: () => undefined,
			onDidDispose: (callback: () => void) => {
				disposeListeners.push(callback);
				return new vscode.Disposable(() => undefined);
			},
		} as unknown as vscode.WebviewPanel;
		return {
			panel,
			messages,
			send: (message: unknown) => listener?.(message),
			dispose: () => disposeListeners.forEach((callback) => callback()),
		};
	}

	test('a conditions message re-pushes one panel and never reloads another', async () => {
		const provider = new EcucEditorProvider();
		const firstDocument = await vscode.workspace.openTextDocument(fixtureUri(FIXTURE));
		const secondDocument = await vscode.workspace.openTextDocument(fixtureUri('editor/render.arxml'));
		const token = new vscode.CancellationTokenSource().token;
		const first = stubPanel();
		const second = stubPanel();
		provider.resolveCustomTextEditor(firstDocument, first.panel, token);
		provider.resolveCustomTextEditor(secondDocument, second.panel, token);
		try {
			const secondHtml = second.panel.webview.html;
			first.send({ type: 'conditions', entries: [{ name: 'CANIPCORETYPE_SC', value: '1' }] });
			assert.ok(
				first.messages.filter((message) => message.type === 'document').length >= 1,
				'the sending panel re-renders'
			);
			assert.strictEqual(second.panel.webview.html, secondHtml, 'the other panel is not reloaded');
			assert.strictEqual(
				second.messages.filter((message) => message.type === 'document').length,
				0,
				'a condition change does not push rows into another panel'
			);
		} finally {
			first.dispose();
			second.dispose();
		}
	});

	test('a disabling condition re-pushes rows with disabled flags and clears them', async () => {
		const provider = new EcucEditorProvider();
		const document = await vscode.workspace.openTextDocument(fixtureUri('editor/syscond.arxml'));
		const stub = stubPanel();
		provider.resolveCustomTextEditor(document, stub.panel, new vscode.CancellationTokenSource().token);
		try {
			stub.send({ type: 'conditions', entries: [{ name: 'CANIPCORETYPE_SC', value: '1' }] });
			const disabled = stub.messages.filter((message) => message.type === 'document').at(-1);
			const selfOff = disabled?.document?.rows?.find((row) => row.label === 'SelfOff');
			assert.strictEqual(selfOff?.disabled, true, 'the condition disables its row');
			assert.strictEqual(selfOff?.disabledBy, 'self');

			stub.send({ type: 'conditions', entries: [{ name: 'CANIPCORETYPE_SC', value: '0' }] });
			const enabled = stub.messages.filter((message) => message.type === 'document').at(-1);
			const cleared = enabled?.document?.rows?.find((row) => row.label === 'SelfOff');
			assert.notStrictEqual(cleared?.disabled, true, 'an enabling value clears the disabled row');
		} finally {
			stub.dispose();
		}
	});

	test('a reloaded page is re-sent the current entries and the row document', async () => {
		const store = {
			load: (): ConditionEntry[] => [{ name: 'A_SC', value: '1' }],
			save: (): Thenable<void> => Promise.resolve(),
		} as unknown as ConditionValueStore;
		const provider = new EcucEditorProvider(store);
		const document = await vscode.workspace.openTextDocument(fixtureUri(FIXTURE));
		const stub = stubPanel();
		provider.resolveCustomTextEditor(document, stub.panel, new vscode.CancellationTokenSource().token);
		try {
			stub.send({ type: 'conditions', entries: [{ name: 'A_SC', value: '2' }] });
			stub.send({ type: 'ready' });
			const refreshed = stub.messages.filter((message) => message.type === 'conditions').at(-1);
			assert.ok(refreshed, 'the host answered the reload');
			assert.deepStrictEqual(refreshed!.entries, [{ name: 'A_SC', value: '2' }]);
			const pushed = stub.messages.filter((message) => message.type === 'document').at(-1);
			assert.ok(pushed?.document?.rows?.length, 'the host re-posted the row document');
		} finally {
			stub.dispose();
		}
	});

	test('the panel shell is static and uses the bundled assets', async () => {
		const provider = new EcucEditorProvider();
		const document = await vscode.workspace.openTextDocument(fixtureUri(FIXTURE));
		const stub = stubPanel();
		provider.resolveCustomTextEditor(document, stub.panel, new vscode.CancellationTokenSource().token);
		try {
			const html = stub.panel.webview.html;
			assert.ok(html.includes('default-src \'none\''), 'strict CSP');
			assert.ok(html.includes('editorViewer.js'), 'the bundled page script');
			assert.ok(html.includes('editorViewer.css'), 'the bundled stylesheet');
			assert.ok(!/<script(?![^>]*src=)[^>]*>[\s\S]*?<\/script>/.test(html), 'no inline page script');
			assert.ok(!html.includes('type="application/json"'), 'no embedded row document');
		} finally {
			stub.dispose();
		}
	});
});
