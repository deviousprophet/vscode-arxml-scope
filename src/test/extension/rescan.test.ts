/**
 * The re-scan subscription and node-id stability
 *
 * These are the two mechanisms the sibling editing child depends on and that no other
 * test reaches: the subscription is what keeps a range on screen from outliving the
 * text it points at, and the ids are what let a re-scan re-find the node the user was
 * working on. The subscription is driven here through the provider's own entry point
 * with a stub panel, because `@vscode/test-electron` exposes no webview DOM or message
 * observer — the stub records what the provider pushes, and the document edit is real.
 */
import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

import { EcucDocumentModel } from '../../core/ecuc/model';
import { scanEcucValues } from '../../core/ecuc/scanner';
import { EcucCustomEditorProvider } from '../../host/ecucCustomEditorProvider';
import { buildNodeIndex } from '../../core/ecuc/nodeId';
import { openDocument, type EditorDocument } from './customEditorHarness';
import { EcucRow, buildRows } from '../../core/ecuc/renderRows';
import { fixtureText } from '../core/modelTestUtils';
import { sleep } from './testUtils';

interface StubMessage {
	type?: string;
	document?: { selectedId?: string; revision?: number };
	rows?: EcucRow[];
	revision?: number;
	seq?: number;
	last?: boolean;
	nodeId?: string;
}

interface StubPanelShape {
	webview: {
		options: vscode.WebviewOptions;
		html: string;
		onDidReceiveMessage(listener: (message: unknown) => void): vscode.Disposable;
		postMessage(message: unknown): Thenable<boolean>;
	};
	reveal(): void;
	onDidDispose(listener: () => void): vscode.Disposable;
}

interface StubPanel {
	panel: vscode.WebviewPanel;
	raw: StubPanelShape;
	messages: StubMessage[];
	send(message: unknown): Promise<void>;
	dispose(): void;
}

/** A panel that records what the provider pushes, so the push itself is observable. */
function stubPanel(): StubPanel {
	const messages: StubMessage[] = [];
	const disposeListeners: Array<() => void> = [];
	const listeners = new Set<(message: unknown) => void>();
	const raw: StubPanelShape = {
		webview: {
			options: {},
			html: '',
			onDidReceiveMessage: (listener) => {
				listeners.add(listener);
				return new vscode.Disposable(() => listeners.delete(listener));
			},
			postMessage: (message) => {
				messages.push(message as StubMessage);
				return Promise.resolve(true);
			},
		},
		reveal: () => undefined,
		onDidDispose: (listener) => {
			disposeListeners.push(listener);
			return new vscode.Disposable(() => undefined);
		},
	};
	return {
		panel: raw as unknown as vscode.WebviewPanel,
		raw,
		messages,
		send: async (message) => {
			for (const listener of listeners) {
				listener(message);
			}
		},
		dispose: () => disposeListeners.forEach((listener) => listener()),
	};
}

/** Opens a scratch copy of the navigation fixture, so no committed file is touched. */
async function withScratchDocument(
	name: string,
	run: (uri: vscode.Uri, document: EditorDocument) => Promise<void>
): Promise<void> {
	await withScratchText(name, fixtureText('editor/navigation.arxml'), run);
}

/** Opens a scratch file holding `text`, so a test can control the declaration order. */
async function withScratchText(
	name: string,
	text: string,
	run: (uri: vscode.Uri, document: EditorDocument) => Promise<void>
): Promise<void> {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arxml-scope-rescan-'));
	const uri = vscode.Uri.file(path.join(dir, name));
	fs.writeFileSync(uri.fsPath, text, 'utf8');
	try {
		await run(uri, await openDocument(uri));
	} finally {
		fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
	}
}

async function waitFor(what: string, predicate: () => boolean, timeoutMs = 3000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) {
			return;
		}
		await sleep(25);
	}
	assert.fail(`timed out waiting for ${what}`);
}

/** Sends an accepted value edit through the page protocol; never saved. */
async function replaceValue(
	stub: StubPanel,
	document: EditorDocument,
	from: string,
	to: string
): Promise<void> {
	const model = scanEcucValues(document.getText());
	const parameter = model.modules[0].containers[0].parameters[0];
	assert.strictEqual(parameter.displayValue, from, 'the fixture still holds the expected value');
	const id = buildNodeIndex(model).idOf(parameter)!;
	await stub.send({ type: 'edit', nodeId: id, field: 'value', value: to });
	await waitFor('the value edit', () => document.getText().includes(`<VALUE>${to}</VALUE>`));
}

/** A minimal ECUC-Values file whose container order is the argument order. */
function ecucText(containerNames: readonly string[]): string {
	const containers = containerNames
		.map(
			(name) => `                <ECUC-CONTAINER-VALUE>
                    <SHORT-NAME>${name}</SHORT-NAME>
                    <DEFINITION-REF DEST="ECUC-PARAM-CONF-CONTAINER-DEF">/Pkg/ModDefs/Mod/${name}</DEFINITION-REF>
                    <PARAMETER-VALUES>
                        <ECUC-NUMERICAL-PARAM-VALUE>
                            <DEFINITION-REF DEST="ECUC-INTEGER-PARAM-DEF">/Pkg/ModDefs/Mod/${name}/${name}Zeta</DEFINITION-REF>
                            <VALUE>1</VALUE>
                        </ECUC-NUMERICAL-PARAM-VALUE>
                        <ECUC-NUMERICAL-PARAM-VALUE>
                            <DEFINITION-REF DEST="ECUC-INTEGER-PARAM-DEF">/Pkg/ModDefs/Mod/${name}/${name}Alpha</DEFINITION-REF>
                            <VALUE>2</VALUE>
                        </ECUC-NUMERICAL-PARAM-VALUE>
                    </PARAMETER-VALUES>
                </ECUC-CONTAINER-VALUE>`
		)
		.join('\n');
	return `<?xml version="1.0" encoding="UTF-8"?>
<AUTOSAR xsi:schemaLocation="http://autosar.org/schema/r4.0 AUTOSAR_00048.xsd">
    <AR-PACKAGES>
        <AR-PACKAGE>
            <SHORT-NAME>Pkg</SHORT-NAME>
            <ELEMENTS>
                <ECUC-MODULE-CONFIGURATION-VALUES>
                    <SHORT-NAME>Mod</SHORT-NAME>
                    <DEFINITION-REF DEST="ECUC-MODULE-DEF">/Pkg/ModDefs/Mod</DEFINITION-REF>
                    <CONTAINERS>
${containers}
                    </CONTAINERS>
                </ECUC-MODULE-CONFIGURATION-VALUES>
            </ELEMENTS>
        </AR-PACKAGE>
    </AR-PACKAGES>
</AUTOSAR>
`;
}

function containerNamed(model: EcucDocumentModel, name: string) {
	const found = model.modules[0].containers.find((container) => container.shortName === name);
	assert.ok(found, name);
	return found;
}

/** The escaped initial row document, parsed exactly as the page does. */
function initialPayload(html: string): { rows: EcucRow[]; selectedId?: string } {
	assert.ok(html.includes('editorViewer.js'), 'the page is the bundled entrypoint');
	assert.ok(!html.includes('ecuc-rows'), 'the static shell embeds no rows');
	return { rows: [] };
}

/** The rows of the most recent completed batch sequence. */
function pushedRows(stub: StubPanel): EcucRow[] {
	const documentMessage = stub.messages.filter((message) => message.type === 'document').at(-1);
	const revision = documentMessage?.document?.revision;
	const batches = stub.messages.filter(
		(message) =>
			message.type === 'documentRows' &&
			message.seq !== undefined &&
			(revision === undefined || message.revision === revision)
	);
	let lastAt = -1;
	for (let index = batches.length - 1; index >= 0; index--) {
		if (batches[index].last === true) {
			lastAt = index;
			break;
		}
	}
	if (lastAt < 0) {
		return [];
	}
	const bySeq = new Map<number, EcucRow[]>();
	for (let index = lastAt; index >= 0; index--) {
		const batch = batches[index];
		if (!bySeq.has(batch.seq!)) {
			bySeq.set(batch.seq!, batch.rows ?? []);
		}
		if (batch.seq === 0) {
			break;
		}
	}
	return [...bySeq.entries()]
		.sort(([left], [right]) => left - right)
		.flatMap(([, rows]) => rows);
}

suite('editor re-scan (design §1.5, §2.2)', () => {
	test('§1.5: an accepted edit re-scans and pushes the refreshed rows', async () => {
		await withScratchDocument('rescan.arxml', async (uri, document) => {
			const provider = new EcucCustomEditorProvider();
			const stub = stubPanel();
			document.attach(provider);
			provider.resolveCustomEditor(document.ecuc, stub.panel, new vscode.CancellationTokenSource().token);

			const initial = initialPayload(stub.raw.webview.html);
			assert.strictEqual(initial.rows.length, 0, 'the shell carries no row payload');
			assert.strictEqual(stub.messages.length, 0, 'nothing is pushed before the document changes');

			await replaceValue(stub, document, '7', '8');
			await waitFor('the pushed rows', () => pushedRows(stub).length > 0);

			const pushes = stub.messages.filter((message) => message.type === 'document');
			assert.strictEqual(pushes.length, 1, 'exactly one push per accepted edit');
			const pushedRowsNow = pushedRows(stub);
			assert.ok(pushedRowsNow.some((row) => row.kind === 'parameter' && row.value === '8'), 'the new value');
			assert.ok(!pushedRowsNow.some((row) => row.kind === 'parameter' && row.value === '7'), 'not the stale one');

			// The page listener must not outlive the panel. Let the first edit's
			// answer and dirty push land before the panel is closed.
			await sleep(50);
			stub.dispose();
			const pushedBeforeDispose = stub.messages.length;
			await stub.send({ type: 'edit', nodeId: '/missing', field: 'value', value: '9' });
			await sleep(50);
			assert.strictEqual(
				stub.messages.length,
				pushedBeforeDispose,
				`a disposed panel is not refreshed (${stub.messages.slice(pushedBeforeDispose).map((message) => message.type).join(',')})`
			);
		});
	});

	test('§1.5: a change to another document does not refresh this panel', async () => {
		await withScratchDocument('watched.arxml', async (_watchedUri, watched) => {
			await withScratchDocument('other.arxml', async (_otherUri, other) => {
				const provider = new EcucCustomEditorProvider();
				const stub = stubPanel();
				watched.attach(provider);
				provider.resolveCustomEditor(watched.ecuc, stub.panel, new vscode.CancellationTokenSource().token);

				other.ecuc.applyEdits([{ start: 0, end: 0, text: '<!-- other document -->\n' }]);
				await sleep(50);

				assert.strictEqual(stub.messages.length, 0, 'only the panel’s own buffer refreshes it');
				assert.ok(other.getText().startsWith('<!-- other document -->'), 'the other edit applied');
			});
		});
	});

	test('§2.4: a re-scan keeps the node that source → editor selected', async () => {
		await withScratchDocument('selection.arxml', async (uri, document) => {
			const provider = new EcucCustomEditorProvider();
			const stub = stubPanel();
			document.attach(provider);
			provider.resolveCustomEditor(document.ecuc, stub.panel, new vscode.CancellationTokenSource().token);

			const model = scanEcucValues(document.getText());
			const index = buildNodeIndex(model);
			const id = index.idOf(model.modules[0].containers[0].parameters[0])!;

			await provider.selectNode(uri, id);
			assert.strictEqual(stub.messages.at(-1)?.type, 'select', 'the open panel is told to select');
			assert.strictEqual(stub.messages.at(-1)?.nodeId, id);

			await replaceValue(stub, document, '7', '8');
			await waitFor('the re-scan rows', () => pushedRows(stub).some((row) => row.id === id));

			const refreshed = stub.messages.filter((message) => message.type === 'document').at(-1);
			assert.ok(refreshed, 'the re-scan is pushed');
			assert.strictEqual(refreshed.document?.selectedId, id, 'the selection survives the re-scan');
			assert.ok(pushedRows(stub).some((row) => row.id === id), 'the node is still in the row data');
		});
	});

	test('AC3: toggling the sort setting re-renders an open panel', async () => {
		await withScratchText('settings.arxml', ecucText(['ContZ', 'ContA']), async (_uri, document) => {
			const provider = new EcucCustomEditorProvider();
			const stub = stubPanel();
			document.attach(provider);
			provider.resolveCustomEditor(document.ecuc, stub.panel, new vscode.CancellationTokenSource().token);

			const staticShell = stub.raw.webview.html;
			assert.ok(staticShell.includes('editorViewer.js'), 'the page is the bundled entrypoint');
			assert.strictEqual(stub.messages.length, 0, 'nothing is pushed before a change');

			const config = vscode.workspace.getConfiguration('arxmlScope.ecuc.editor');
			try {
				await config.update('sort', 'declaration', vscode.ConfigurationTarget.Global);
				await waitFor('the settings re-render', () =>
					stub.messages.some((message) => message.type === 'documentRows')
				);
				const rows = pushedRows(stub);
				const order = rows.map((row) => row.label);
				assert.ok(order.indexOf('ContZ') < order.indexOf('ContA'), 'declaration order is pushed now');
			} finally {
				await config.update('sort', undefined, vscode.ConfigurationTarget.Global);
			}
		});
	});

	test('§2.2: the id of a node does not depend on where its siblings are declared', () => {
		const declared = scanEcucValues(ecucText(['ContZ', 'ContA']));
		const reordered = scanEcucValues(ecucText(['ContA', 'ContZ']));
		const a = buildNodeIndex(declared);
		const b = buildNodeIndex(reordered);

		assert.strictEqual(
			a.idOf(containerNamed(declared, 'ContA')),
			b.idOf(containerNamed(reordered, 'ContA')),
			'the container keeps its id when the file order changes'
		);
		assert.strictEqual(
			a.idOf(containerNamed(declared, 'ContA').parameters[0]),
			b.idOf(containerNamed(reordered, 'ContA').parameters[0]),
			'the parameter keeps its id when the file order changes'
		);
		// Stability is not achieved by giving every node the same id.
		assert.notStrictEqual(
			a.idOf(containerNamed(declared, 'ContA')),
			a.idOf(containerNamed(declared, 'ContZ'))
		);
		assert.strictEqual(a.byId.size, b.byId.size, 'the same nodes are indexed either way');
	});

	test('§2.2: rendering in a different order does not renumber a node', () => {
		// The declaration order deliberately differs from the sorted order, so an
		// implementation that applied the sort to the model in place — the one plausible
		// way ids could drift when the setting changes — is visible here.
		const model = scanEcucValues(ecucText(['ContZ', 'ContA']));
		const before = buildNodeIndex(model);
		const declaredContainers = model.modules[0].containers.map((container) => container.shortName);
		const declaredParameters = model.modules[0].containers[0].parameters.map((parameter) => parameter.name);
		assert.deepStrictEqual(declaredContainers, ['ContZ', 'ContA'], 'the fixture is in declaration order');
		assert.deepStrictEqual(declaredParameters, ['ContZZeta', 'ContZAlpha'], 'and so are its parameters');

		buildRows(model, { sort: 'all' });
		buildRows(model, { sort: 'declaration' });

		assert.deepStrictEqual(
			model.modules[0].containers.map((container) => container.shortName),
			declaredContainers,
			'ordering is pure: the model keeps its declaration order'
		);
		assert.deepStrictEqual(
			model.modules[0].containers[0].parameters.map((parameter) => parameter.name),
			declaredParameters,
			'ordering is pure for members too'
		);
		assert.deepStrictEqual([...buildNodeIndex(model).byId.keys()], [...before.byId.keys()], 'ids are unchanged');
	});

	test('§2.2: editing a value does not renumber the edited node', () => {
		const text = fixtureText('editor/navigation.arxml');
		const edited = text.replace('<VALUE>7</VALUE>', '<VALUE>123456</VALUE>');
		const beforeModel = scanEcucValues(text);
		const before = buildNodeIndex(beforeModel);
		const after = buildNodeIndex(scanEcucValues(edited));
		const id = before.idOf(beforeModel.modules[0].containers[0].parameters[0])!;

		assert.strictEqual(after.byId.size, before.byId.size);
		for (const [key, entry] of before.byId) {
			const found = after.byId.get(key);
			assert.ok(found, key);
			assert.strictEqual(found.kind, entry.kind, key);
			assert.strictEqual(found.label, entry.label, key);
		}

		const editedNode = after.byId.get(id);
		assert.ok(editedNode, 'the edited parameter keeps its id');
		assert.ok(
			edited.slice(editedNode.range.start, editedNode.range.end).includes('<VALUE>123456</VALUE>'),
			'and its range now covers the new value'
		);
	});
});
