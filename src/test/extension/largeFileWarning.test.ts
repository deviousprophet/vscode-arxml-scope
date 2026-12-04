/**
 * The open-time large-file warning. The decision is pure (covered in
 * `core/documentSize.test.ts`); this suite drives the real provider with a stub
 * webview panel to prove the warning never blocks, never opens the text editor
 * on its own, and is evaluated once per open.
 */
import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

import { fixtureText } from '../core/modelTestUtils';
import { sleep } from './testUtils';
import { EcucCustomEditorProvider } from '../../host/ecucCustomEditorProvider';
import { indexSettings } from '../../host/indexService';
import { openEditor, type EditorDocument } from './customEditorHarness';

const MiB = 1024 * 1024;
const LIMIT_KEY = 'largeFileLimitMB';

interface StubMessage {
	type?: string;
	document?: unknown;
}

interface StubPanel {
	panel: vscode.WebviewPanel;
	html(): string;
	messages: StubMessage[];
	send(message: unknown): Promise<void>;
	dispose(): void;
}

/** A panel that records what the provider paints and delivers page messages. */
function stubPanel(): StubPanel {
	const messages: StubMessage[] = [];
	const listeners: Array<(message: unknown) => void> = [];
	const disposeListeners: Array<() => void> = [];
	const raw = {
		webview: {
			options: {},
			html: '',
			onDidReceiveMessage: (listener: (message: unknown) => void) => {
				listeners.push(listener);
				return new vscode.Disposable(() => undefined);
			},
			postMessage: (message: unknown) => {
				messages.push(message as StubMessage);
				return Promise.resolve(true);
			},
		},
		reveal: () => undefined,
		dispose: () => undefined,
		onDidDispose: (listener: () => void) => {
			disposeListeners.push(listener);
			return new vscode.Disposable(() => undefined);
		},
	};
	return {
		panel: raw as unknown as vscode.WebviewPanel,
		html: () => raw.webview.html,
		messages,
		send: async (message) => {
			for (const listener of [...listeners]) {
				listener(message);
			}
		},
		dispose: () => disposeListeners.forEach((listener) => listener()),
	};
}

interface CapturedWarning {
	message: string;
	options: unknown;
	actions: string[];
	resolve(choice: string | undefined): void;
}

interface Harness {
	warnings: CapturedWarning[];
	/** `vscode.openWith(uri, 'default')` calls, captured instead of executed. */
	openWith: string[];
	stub: StubPanel;
	panel: vscode.WebviewPanel;
	document: EditorDocument;
	provider: EcucCustomEditorProvider;
}

/**
 * Open one small file above a 1 MiB warning limit with the provider. The modal
 * is captured, not shown: a real modal would hold the test host open.
 */
async function withWarnedDocument(run: (harness: Harness) => Promise<void>): Promise<void> {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arxml-large-file-'));
	const uri = vscode.Uri.file(path.join(dir, 'large.arxml'));
	const text = `${fixtureText('basic.arxml')}\n<!-- ${'x'.repeat(MiB)} -->`;
	fs.writeFileSync(uri.fsPath, text);

	const config = vscode.workspace.getConfiguration('arxmlScope.ecuc');
	const warningApi = vscode.window as unknown as {
		showWarningMessage: (...args: unknown[]) => Thenable<string | undefined>;
	};
	const commandApi = vscode.commands as unknown as {
		executeCommand: (command: string, ...args: unknown[]) => Thenable<unknown>;
	};
	const savedWarning = warningApi.showWarningMessage;
	const savedCommand = commandApi.executeCommand;
	const warnings: CapturedWarning[] = [];
	const openWith: string[] = [];
	warningApi.showWarningMessage = (message: unknown, options: unknown, ...actions: unknown[]) =>
		new Promise<string | undefined>((resolve) => {
			warnings.push({
				message: String(message),
				options,
				actions: actions.map(String),
				resolve,
			});
		});
	commandApi.executeCommand = (command: string, ...args: unknown[]) => {
		if (command === 'vscode.openWith' && args[1] === 'default') {
			openWith.push(String(args[0]));
			return Promise.resolve(undefined);
		}
		return savedCommand(command, ...args);
	};

	const stub = stubPanel();
	try {
		await config.update(LIMIT_KEY, 1, vscode.ConfigurationTarget.Workspace);
		const provider = new EcucCustomEditorProvider();
		const document = await openEditor(provider, uri, stub.panel);
		await run({ warnings, openWith, stub, panel: stub.panel, document, provider });
	} finally {
		warningApi.showWarningMessage = savedWarning;
		commandApi.executeCommand = savedCommand;
		stub.dispose();
		await config.update(LIMIT_KEY, undefined, vscode.ConfigurationTarget.Workspace);
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

suite('large-file open warning', () => {
	test('a warned open offers both choices, never blocks and never falls back to text', async () => {
		await withWarnedDocument(async ({ warnings, openWith, stub, document }) => {
			assert.match(stub.html(), /id="large-file-open"/);
			assert.match(stub.html(), />Open Anyway</);
			assert.match(stub.html(), />Open in Text Editor</);
			assert.strictEqual(warnings.length, 1, 'one warning per open');
			assert.deepStrictEqual(warnings[0].actions, ['Open Anyway', 'Open in Text Editor']);
			assert.strictEqual((warnings[0].options as { modal?: boolean }).modal, true, 'the warning is modal');
			assert.match(warnings[0].message, /large\.arxml/);
			assert.match(warnings[0].message, /1 MiB/);
			assert.deepStrictEqual(openWith, [], 'nothing opens the text editor automatically');

			// Dismissing the modal leaves the recoverable notice with both actions.
			warnings[0].resolve(undefined);
			await sleep(25);
			assert.match(stub.html(), /This file is large/);
			assert.deepStrictEqual(openWith, []);

			await stub.send({ type: 'ready' });
			const content = stub.messages.find((message) => message.type === 'largeFileNotice');
			assert.ok(content, 'the page asked for the notice content');

			// The page's `Open Anyway` runs the normal editor path in place.
			await stub.send({ type: 'largeFileNoticeAction', action: 'open' });
			assert.match(stub.html(), /id="tree"/, 'the editor replaced the notice');
			await stub.send({ type: 'ready' });

			// An edit message never re-prompts.
			await stub.send({ type: 'edit', nodeId: '/missing', field: 'value', value: '1' });
			await sleep(100);
			assert.strictEqual(
				warnings.length,
				1,
				`edits do not re-evaluate the open warning: ${warnings.map((warning) => warning.message).join(' | ')}`
			);
			assert.deepStrictEqual(openWith, []);
		});
	});

	test('the notice text action is the explicit text-editor choice', async () => {
		await withWarnedDocument(async ({ warnings, openWith, stub, document }) => {
			warnings[0].resolve(undefined);
			await sleep(25);
			await stub.send({ type: 'largeFileNoticeAction', action: 'text' });
			await sleep(25);
			assert.deepStrictEqual(openWith, [document.uri.toString()]);
			assert.match(stub.html(), /This file is large/, 'the notice is not replaced automatically');
		});
	});

	test('the modal actions always bypass or hand over explicitly', async () => {
		await withWarnedDocument(async ({ warnings, openWith, stub, document }) => {
			warnings[0].resolve('Open in Text Editor');
			await sleep(25);
			assert.deepStrictEqual(openWith, [document.uri.toString()]);
			assert.match(stub.html(), /This file is large/);
		});
		await withWarnedDocument(async ({ warnings, stub }) => {
			warnings[0].resolve('Open Anyway');
			await sleep(25);
			assert.match(stub.html(), /id="tree"/, 'Open Anyway always opens the ECUC editor');
			await stub.send({ type: 'ready' });
		});
	});

	test('the warning limit leaves the index and validation limits alone', async () => {
		const indexBefore = indexSettings();
		const validation = vscode.workspace.getConfiguration('arxmlScope.validation');
		const enabledBefore = validation.get('enabled');
		const crossFileBefore = validation.get('crossFileRules');
		const ecuc = vscode.workspace.getConfiguration('arxmlScope.ecuc');
		try {
			await ecuc.update(LIMIT_KEY, 1, vscode.ConfigurationTarget.Workspace);
			assert.deepStrictEqual(indexSettings(), indexBefore, 'the index limit is unchanged');
			assert.strictEqual(validation.get('enabled'), enabledBefore, 'validation stays enabled');
			assert.strictEqual(validation.get('crossFileRules'), crossFileBefore, 'cross-file rules are unchanged');
		} finally {
			await ecuc.update(LIMIT_KEY, undefined, vscode.ConfigurationTarget.Workspace);
		}
	});
});
