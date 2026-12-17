/**
 * The provider's index seam: an index change refreshes only the selected
 * details, never re-pushing rows or the document. Definition metadata itself
 * arrives on the engine rows.
 */
import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

import { EcucCustomEditorProvider, type DefinitionSource } from '../../host/ecucCustomEditorProvider';
import { openEditor } from './customEditorHarness';
import { sleep } from './testUtils';

interface PushedDocument {
	type?: string;
	rows?: Array<{ label?: string }>;
}

interface StubPanel {
	panel: vscode.WebviewPanel;
	messages: PushedDocument[];
	send(message: unknown): void;
	dispose(): void;
}

function stubPanel(): StubPanel {
	const messages: PushedDocument[] = [];
	const disposeListeners: Array<() => void> = [];
	let listener: ((message: unknown) => void) | undefined;
	const raw = {
		webview: {
			options: {},
			html: '',
			onDidReceiveMessage: (next: (message: unknown) => void) => {
				listener = next;
				return new vscode.Disposable(() => undefined);
			},
			postMessage: (message: unknown) => {
				messages.push(message as PushedDocument);
				return Promise.resolve(true);
			},
		},
		reveal: () => undefined,
		onDidDispose: (dispose: () => void) => {
			disposeListeners.push(dispose);
			return new vscode.Disposable(() => undefined);
		},
	};
	return {
		panel: raw as unknown as vscode.WebviewPanel,
		messages,
		send: (message) => listener?.(message),
		dispose: () => disposeListeners.forEach((dispose) => dispose()),
	};
}

suite('provider definitions (extension)', () => {
	test('REC-18 an index change does not re-push the open document', async () => {
		let listener: (() => void) | undefined;
		const source: DefinitionSource = {
			subscribe: (next) => {
				listener = next;
				return { dispose: () => undefined };
			},
		};
		const provider = new EcucCustomEditorProvider(undefined, undefined, source);
		const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'arxml-scope-def-')), 'values.arxml');
		fs.writeFileSync(
			file,
			`<AUTOSAR><AR-PACKAGES><AR-PACKAGE><SHORT-NAME>P</SHORT-NAME><ELEMENTS><ECUC-MODULE-CONFIGURATION-VALUES><SHORT-NAME>M</SHORT-NAME><CONTAINERS><ECUC-CONTAINER-VALUE><SHORT-NAME>C</SHORT-NAME><PARAMETER-VALUES><ECUC-NUMERICAL-PARAM-VALUE><DEFINITION-REF DEST="ECUC-INTEGER-PARAM-DEF">/P/M/C/TimeoutSeconds</DEFINITION-REF><VALUE>42</VALUE></ECUC-NUMERICAL-PARAM-VALUE></PARAMETER-VALUES></ECUC-CONTAINER-VALUE></CONTAINERS></ECUC-MODULE-CONFIGURATION-VALUES></ELEMENTS></AR-PACKAGE></AR-PACKAGES></AUTOSAR>`
		);
		const stub = stubPanel();
		await openEditor(provider, vscode.Uri.file(file), stub.panel);
		stub.send({ type: 'ready' });
		await sleep(50);

		const first = stub.messages.filter((message) => message.type === 'documentRows').pop();
		assert.ok(first?.rows, 'the initial push carries rows');
		assert.ok(
			first!.rows!.some((row) => row.label === 'TimeoutSeconds'),
			'the parameter row is present'
		);

		const pushed = stub.messages.filter((message) => message.type === 'document' || message.type === 'documentRows').length;
		listener!();
		await sleep(50);
		assert.strictEqual(
			stub.messages.filter((message) => message.type === 'document' || message.type === 'documentRows').length,
			pushed,
			'an index change with no selection posts no document repaint'
		);

		stub.dispose();
		fs.rmSync(path.dirname(file), { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
	});
});
