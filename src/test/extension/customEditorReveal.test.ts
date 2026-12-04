/**
 * Cross-file reveal and references without a TextDocument: ECUC targets are read
 * with `workspace.fs` and opened in the custom editor at the resolved node. This is
 * the path that also works for targets above the 50 MB text-document limit.
 */
import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

import { scanEcucValues } from '../../core/ecuc/scanner';
import { buildNodeIndex } from '../../core/ecuc/nodeId';
import type { IndexElement, IndexReference } from '../../core/index/indexModel';
import type { ElementResolution } from '../../core/index/workspaceView';
import {
	EcucCustomEditorProvider,
	type DefinitionSource,
} from '../../host/ecucCustomEditorProvider';
import { openEditor, type EditorDocument } from './customEditorHarness';
import { revealRangeInTextEditor, setEcucRevealHandler } from '../../host/navigation';
import { fixtureText } from '../core/modelTestUtils';
import { sleep } from './testUtils';

interface StubPanel {
	panel: vscode.WebviewPanel;
	messages: Array<{ type?: string; nodeId?: string }>;
	send(message: unknown): Promise<void>;
	dispose(): void;
}

function stubPanel(): StubPanel {
	const messages: Array<{ type?: string; nodeId?: string }> = [];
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
				messages.push(message as { type?: string; nodeId?: string });
				return Promise.resolve(true);
			},
		},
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

interface Fixture {
	provider: EcucCustomEditorProvider;
	sourceStub: StubPanel;
	targetStub: StubPanel;
	cleanup(): void;
}

async function withEditor(
	run: (
		fixture: Fixture,
		targetUri: vscode.Uri,
		targetRange: { start: number; end: number },
		targetId: string,
		targetDocument: EditorDocument
	) => Promise<void>
): Promise<void> {
	const folder = vscode.workspace.workspaceFolders?.[0];
	assert.ok(folder, 'the test host has a workspace folder');
	const dir = fs.mkdtempSync(path.join(folder.uri.fsPath, 'arxml-reveal-custom-'));
	const sourceFile = path.join(dir, 'source.arxml');
	const targetFile = path.join(dir, 'target.arxml');
	fs.writeFileSync(sourceFile, fixtureText('editor/navigation.arxml'), 'utf8');
	fs.writeFileSync(targetFile, fixtureText('editor/render.arxml'), 'utf8');
	const targetUri = vscode.Uri.file(targetFile);

	const targetModel = scanEcucValues(fs.readFileSync(targetFile, 'utf8'));
	const targetNode = targetModel.modules[0].containers[0];
	const targetId = buildNodeIndex(targetModel).idOf(targetNode)!;
	const targetRange = targetNode.range;

	const source: DefinitionSource = {
		subscribe: () => ({ dispose: () => undefined }),
		resolveTargetAsync: async () =>
			({
				ok: true,
				element: {
					kind: 'container',
					path: targetNode.shortName ?? 'target',
					file: targetUri.toString(),
					range: targetRange,
				},
				copies: [],
			}) as ElementResolution,
		referencesForAsync: async () => [
			{
				kind: 'reference',
				file: targetUri.toString(),
				range: targetRange,
				definitionRef: '/Pkg/Target',
				sourcePath: '/Pkg/Source',
			} as IndexReference,
		],
	};
	const provider = new EcucCustomEditorProvider(undefined, undefined, source);
	const sourceStub = stubPanel();
	const targetStub = stubPanel();
	await openEditor(provider, vscode.Uri.file(sourceFile), sourceStub.panel);
	const targetDocument = await openEditor(provider, targetUri, targetStub.panel);
	try {
		await run(
			{
				provider,
				sourceStub,
				targetStub,
				cleanup: () => {
					sourceStub.dispose();
					targetStub.dispose();
					fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
				},
			},
			targetUri,
			targetRange,
			targetId,
			targetDocument
		);
	} finally {
		sourceStub.dispose();
		targetStub.dispose();
		fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
	}
}

/** Records `openTextDocument` calls while a reveal runs. */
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
	return {
		calls,
		restore: () => {
			workspace.openTextDocument = saved;
		},
	};
}

suite('custom-editor reveal', () => {
	test('follow opens an ECUC target in the custom editor, not a TextDocument', async () => {
		await withEditor(async ({ sourceStub, targetStub }, targetUri, _range, targetId) => {
			const sourceText = fixtureText('editor/navigation.arxml');
			const sourceModel = scanEcucValues(sourceText);
			const reference = sourceModel.modules[0].containers[0].references[0];
			const referenceId = buildNodeIndex(sourceModel).idOf(reference)!;

			const spy = spyTextDocuments();
			try {
				await sourceStub.send({ type: 'follow', nodeId: referenceId });
				await waitFor('the target selection', () =>
					targetStub.messages.some((message) => message.type === 'select' && message.nodeId === targetId)
				);
				assert.ok(!spy.calls.includes(targetUri.toString()), 'the target file was not opened as text');
			} finally {
				spy.restore();
			}
		});
	});

	test('references open the chosen ECUC target in the custom editor', async () => {
		await withEditor(async ({ sourceStub, targetStub }, targetUri, _range, targetId) => {
			const sourceText = fixtureText('editor/navigation.arxml');
			const sourceModel = scanEcucValues(sourceText);
			const container = sourceModel.modules[0].containers[0];
			const containerId = buildNodeIndex(sourceModel).idOf(container)!;

			const window = vscode.window as unknown as {
				showQuickPick: typeof vscode.window.showQuickPick;
			};
			const saved = window.showQuickPick;
			window.showQuickPick = (async (items: readonly unknown[]) => items[0]) as typeof vscode.window.showQuickPick;
			const spy = spyTextDocuments();
			try {
				await sourceStub.send({ type: 'references', nodeId: containerId });
				await waitFor('the reference selection', () =>
					targetStub.messages.some((message) => message.type === 'select' && message.nodeId === targetId)
				);
				assert.ok(!spy.calls.includes(targetUri.toString()), 'the reference target was not opened as text');
			} finally {
				window.showQuickPick = saved;
				spy.restore();
			}
		});
	});

	test('the reveal hook leaves small ECUC files to the text editor', async () => {
		await withEditor(async ({ provider }, targetUri, targetRange, _targetId, targetDocument) => {
			setEcucRevealHandler((uri, range) => provider.revealOpenOrLarge(uri, range));
			const spy = spyTextDocuments();
			try {
				assert.strictEqual(await provider.revealOpenOrLarge(targetUri, targetRange), false);
				await revealRangeInTextEditor({ uri: targetUri, text: targetDocument.getText() }, targetRange);
				assert.ok(spy.calls.includes(targetUri.toString()), 'small targets keep the text editor');
			} finally {
				setEcucRevealHandler(undefined);
				spy.restore();
			}
		});
	});
});
