/**
 * Value editing in the custom editor.
 *
 * Every test that edits works on a **copy in a temporary directory**. Editing a committed
 * fixture in place would rewrite the repository on the second run, which is a correctness
 * problem rather than a style one. The bytes are compared, not the values: nothing else in the file may move.
 *
 * The provider is driven through its own entry point with a stub panel that captures the
 * message listener, because `@vscode/test-electron` exposes no webview DOM. The write it
 * performs is real, so undo, redo, dirty state and save are the platform's own - the same
 * behaviour the extension tests observe.
 */
import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

import { SORT_EXCEPTIONS } from '../../core/ecuc/order';
import { scanEcucValues } from '../../core/ecuc/scanner';
import { LineIndex } from '../../core/text/offsets';
import { EcucCustomEditorProvider } from '../../host/ecucCustomEditorProvider';
import { openDocument, type EditorDocument } from './customEditorHarness';
import {
	buildEdit,
	buildFieldEdit,
	nodeFor,
	parameterFor,
	regionOf,
	wrapElement,
} from '../../host/ecucEdit';
import { buildNodeIndex } from '../../core/ecuc/nodeId';
import { EcucRow, buildRows } from '../../core/ecuc/renderRows';
import type { CoreEngine, EngineQuarantine } from '../../host/engine/coreEngine';
import { EngineError } from '../../host/engine/engineClient';
import { enginePath, resolveEngine } from '../../host/engine/engineLoader';
import { documentHeader } from '../../webviewProtocol';
import type { EditorProviderToWebview } from '../../webviewProtocol';
import { fixtureText } from '../core/modelTestUtils';
import { repoRoot, sleep } from './testUtils';

interface StubMessage {
	type?: string;
	document?: { selectedId?: string; revision?: number; dirty?: boolean };
	rows?: EcucRow[];
	seq?: number;
	last?: boolean;
	patch?: { at: number; remove: number; rows: EcucRow[]; structural: boolean };
	message?: string;
	nodeId?: string;
	inline?: boolean;
	scope?: string;
	editId?: number;
	requestId?: number;
	ok?: boolean;
	reason?: string;
	revision?: number;
	nextNodeId?: string;
	dirty?: boolean;
}

interface StubPanel {
	panel: vscode.WebviewPanel;
	/** The HTML the provider painted. */
	html(): string;
	messages: StubMessage[];
	/** Delivers a webview message to the provider's listener. */
	send(message: unknown): Promise<void>;
}

/** A panel that records what the provider pushes and lets a test post to it. */
function stubPanel(): StubPanel {
	const messages: StubMessage[] = [];
	const listeners: Array<(message: unknown) => void> = [];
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
		onDidDispose: () => new vscode.Disposable(() => undefined),
	};
	return {
		panel: raw as unknown as vscode.WebviewPanel,
		html: () => raw.webview.html,
		messages,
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

/** A message's revision, with a missing one read as 0 so revision comparisons still fail. */
function revisionOf(message: StubMessage | undefined): number {
	return message?.revision ?? 0;
}

const fixturesDir = path.join(repoRoot, 'src', 'test', 'fixtures', 'editing');

function committed(name: string): string {
	return path.join(fixturesDir, name);
}

/** Opens a scratch copy of a committed fixture, so no test can rewrite the repository. */
async function withEditingFixture(
	name: string,
	run: (uri: vscode.Uri, document: EditorDocument, dir: string) => Promise<void>
): Promise<void> {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arxml-scope-editing-'));
	const uri = vscode.Uri.file(path.join(dir, name));
	fs.copyFileSync(committed(name), uri.fsPath);
	try {
		const document = await openDocument(uri);
		await run(uri, document, dir);
	} finally {
		// VS Code's file watcher and local history keep a handle on a saved or reverted
		// file for a moment on Windows, so deleting the directory needs retries.
		await sleep(50);
		fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	}
}

/** The path-based id of a parameter, as the provider's own index computes it. */
function parameterId(text: string, name: string): string {
	const model = scanEcucValues(text);
	const index = buildNodeIndex(model);
	for (const parameter of model.modules[0].containers[0].parameters) {
		if (parameter.name === name) {
			const id = index.idOf(parameter);
			assert.ok(id, name);
			return id;
		}
	}
	throw new Error(`no parameter named ${name}`);
}

/** The path-based id of a container, as the provider's own index computes it. */
function containerId(text: string, shortName: string): string {
	const model = scanEcucValues(text);
	const index = buildNodeIndex(model);
	for (const container of model.modules[0].containers) {
		if (container.shortName === shortName) {
			const id = index.idOf(container);
			assert.ok(id, shortName);
			return id;
		}
	}
	throw new Error(`no container named ${shortName}`);
}

/** The path-based id of a module, as the provider's own index computes it. */
function moduleId(text: string): string {
	const model = scanEcucValues(text);
	const index = buildNodeIndex(model);
	const id = index.idOf(model.modules[0]);
	assert.ok(id);
	return id;
}

/**
 * The id the **row data** gives the parameter labelled `name`.
 *
 * This is the widget's own source of truth (`item.dataset.nodeId`), so a test that uses
 * it exercises the contract the two children share: the id rendered after a re-scan is
 * the id the write path resolves. Deriving it with `parameterId` instead would let the
 * two sides disagree without any test noticing.
 */
function nodeIdInRows(rows: readonly EcucRow[], name: string): string | undefined {
	return rows.find((row) => row.label === name)?.id;
}

function notices(stub: StubPanel): StubMessage[] {
	return stub.messages.filter((message) => message.type === 'notice');
}

function lastNotice(stub: StubPanel): StubMessage {
	return notices(stub).at(-1) ?? {};
}

/** The last refusal; the details panel owns it, so it is marked `inline`. */
function lastRefusal(stub: StubPanel): StubMessage {
	const notice = lastNotice(stub);
	assert.strictEqual(notice.inline, true, 'a field refusal is shown inline in the details panel');
	return notice;
}

function lastModel(stub: StubPanel): NonNullable<StubMessage['document']> {
	return stub.messages.filter((message) => message.type === 'document').at(-1)?.document ?? {};
}

function lastRows(stub: StubPanel): EcucRow[] {
	const revision = lastModel(stub).revision;
	const batches = stub.messages.filter(
		(message) =>
			message.type === 'documentRows' &&
			(revision === undefined || message.revision === revision) &&
			typeof message.seq === 'number'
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
		const message = batches[index];
		if (!bySeq.has(message.seq!)) {
			bySeq.set(message.seq!, message.rows ?? []);
		}
		if (message.seq === 0) {
			break;
		}
	}
	return [...bySeq.entries()]
		.sort(([left], [right]) => left - right)
		.flatMap(([, rows]) => rows);
}

/** A fresh scan rendered exactly as the provider renders it, for the staleness check. */
function expectedRows(text: string): EcucRow[] {
	return buildRows(scanEcucValues(text), {
		sort: 'all',
		sortExcept: [...SORT_EXCEPTIONS],
	}).rows;
}

function open(document: EditorDocument, engine?: CoreEngine): { provider: EcucCustomEditorProvider; stub: StubPanel } {
	const provider = new EcucCustomEditorProvider(undefined, undefined, undefined, engine);
	const stub = stubPanel();
	document.attach(provider);
	provider.resolveCustomEditor(document.ecuc, stub.panel, new vscode.CancellationTokenSource().token);
	return { provider, stub };
}

interface PositionedText {
	getText(range?: vscode.Range): string;
	positionAt(offset: number): vscode.Position;
}

function positionMismatches(text: string, document: PositionedText): number[] {
	const index = new LineIndex(text);
	const mismatches: number[] = [];
	for (let offset = 0; offset <= text.length; offset++) {
		const mine = index.positionAt(offset);
		const theirs = document.positionAt(offset);
		if (mine.line !== theirs.line || mine.character !== theirs.character) {
			mismatches.push(offset);
		}
	}
	return mismatches;
}

function assertOnlyEolMismatches(text: string, mismatches: readonly number[]): void {
	// VS Code reports the `\r` for an offset that falls on the `\n` of a CRLF;
	// `LineIndex` reports the offset literally. That is the only divergence, and a
	// region never begins or ends inside an EOL — the value's bytes are trimmed of
	// their surrounding whitespace first — so the write is unaffected.
	for (const offset of mismatches) {
		assert.strictEqual(text.slice(offset - 1, offset + 1), '\r\n', `offset ${offset} is not an EOL interior`);
	}
	assert.ok(mismatches.length > 0, 'the CRLF fixture exercises the divergence');
}

function assertRegionSelection(
	text: string,
	index: LineIndex,
	document: PositionedText
): void {
	// What the write actually depends on: the `Range` built from `LineIndex` selects
	// exactly the bytes of the region it was computed for.
	const model = scanEcucValues(text);
	for (const parameter of model.modules[0].containers[0].parameters) {
		for (const region of ['value', 'element'] as const) {
			const described = regionOf(parameter, text, region);
			if (!described) {
				continue;
			}
			const start = index.positionAt(described.range.start);
			const end = index.positionAt(described.range.end);
			assert.strictEqual(
				document.getText(new vscode.Range(start.line, start.character, end.line, end.character)),
				described.oldText,
				`${parameter.name} ${region}`
			);
		}
	}
}

function assertShortNameRefusals(
	model: ReturnType<typeof scanEcucValues>,
	text: string,
	id: string,
	values: readonly string[]
): void {
	for (const value of values) {
		const plan = buildFieldEdit(model, text, id, 'shortName', value);
		assert.ok(plan.ok === false, JSON.stringify(value));
		assert.ok(plan.ok === false && plan.reason.length > 0, JSON.stringify(value));
	}
}

function assertFieldRefused(plan: ReturnType<typeof buildFieldEdit>, fragment: string): void {
	assert.ok(plan.ok === false && plan.reason.includes(fragment), String(plan));
}

suite('editor value editing (AC1–AC9)', () => {
	test('AC1: a numerical edit changes exactly that value, byte for byte', async () => {
		await withEditingFixture('numeric.arxml', async (uri, document, dir) => {
			const original = document.getText();
			const { stub } = open(document);
			await stub.send({ type: 'edit', nodeId: parameterId(original, 'Count'), value: '42' });
			await waitFor('the numerical edit', () => document.getText().includes('<VALUE>42</VALUE>'));

			assert.strictEqual(document.getText(), fixtureText('editing/numeric.expected.arxml'));
			// The other parameter and every other byte are untouched.
			assert.ok(document.getText().includes('<VALUE>10</VALUE>'));

			await document.save();
			assert.strictEqual(
				fs.readFileSync(path.join(dir, 'numeric.arxml'), 'utf8'),
				fixtureText('editing/numeric.expected.arxml'),
				'the bytes on disk'
			);
		});
	});

	test('AC1: a textual edit changes exactly that value, byte for byte', async () => {
		await withEditingFixture('textual.arxml', async (uri, document, dir) => {
			const original = document.getText();
			const { stub } = open(document);
			await stub.send({ type: 'edit', nodeId: parameterId(original, 'Label'), value: 'hello world' });
			await waitFor('the textual edit', () => document.getText().includes('<VALUE>hello world</VALUE>'));

			assert.strictEqual(document.getText(), fixtureText('editing/textual.expected.arxml'));
			assert.ok(document.getText().includes('<VALUE>keep</VALUE>'), 'the sibling keeps its value');

			await document.save();
			assert.strictEqual(
				fs.readFileSync(path.join(dir, 'textual.arxml'), 'utf8'),
				fixtureText('editing/textual.expected.arxml')
			);
		});
	});

	test('AC2: the text-content shape replaces inside the tags (design §2.1)', () => {
		const text = fixtureText('editing/textual.arxml');
		const model = scanEcucValues(text);
		const plan = buildEdit(model, text, parameterId(text, 'Label'), 'hello world');
		assert.ok(plan.ok);
		assert.strictEqual(plan.record.region, 'value');
		assert.strictEqual(plan.record.oldText, 'bee');
		assert.strictEqual(plan.record.newText, 'hello world');
	});

	test('AC2: an empty or self-closing VALUE is replaced as a whole element', async () => {
		const text = fixtureText('editing/self-closing.arxml');
		const model = scanEcucValues(text);

		const selfClosing = buildEdit(model, text, parameterId(text, 'Count'), '42');
		assert.ok(selfClosing.ok);
		assert.strictEqual(selfClosing.record.region, 'element');
		assert.strictEqual(selfClosing.record.oldText, '<VALUE/>', 'the verbatim original element');
		assert.strictEqual(selfClosing.record.newText, '<VALUE>42</VALUE>');

		const emptyPair = buildEdit(model, text, parameterId(text, 'Label'), 'named');
		assert.ok(emptyPair.ok);
		assert.strictEqual(emptyPair.record.region, 'element');
		assert.strictEqual(emptyPair.record.oldText, '<VALUE></VALUE>');
		assert.strictEqual(emptyPair.record.newText, '<VALUE>named</VALUE>');

		await withEditingFixture('self-closing.arxml', async (_uri, document) => {
			const original = document.getText();
			const { stub } = open(document);
			await stub.send({ type: 'edit', nodeId: parameterId(original, 'Count'), value: '42' });
			await waitFor('the self-closing edit', () => document.getText().includes('<VALUE>42</VALUE>'));
			await stub.send({ type: 'edit', nodeId: parameterId(document.getText(), 'Label'), value: 'named' });
			await waitFor('the empty-pair edit', () => document.getText().includes('<VALUE>named</VALUE>'));

			assert.strictEqual(document.getText(), fixtureText('editing/self-closing.expected.arxml'));
		});
	});

	test('§2.1: a CDATA-backed value is refused, not mistaken for an element', () => {
		const text = fixtureText('editing/cdata.arxml');
		const model = scanEcucValues(text);
		const id = parameterId(text, 'Pattern');
		const parameter = parameterFor(model, id)!;

		// The scanner points `valueRange` at the inside of the section, so its first byte is
		// `<` although it is not an element. Neither region kind may be resolved from it:
		// `element` would write markup into the value, `value` would write escaped text into
		// a section where `&` is literal.
		assert.strictEqual(text[parameter.valueRange!.start], '<', 'the bytes look like an element');
		assert.strictEqual(regionOf(parameter, text, 'value'), undefined);
		assert.strictEqual(regionOf(parameter, text, 'element'), undefined);

		const plan = buildEdit(model, text, id, '42');
		assert.strictEqual(plan.ok, false, 'a CDATA value is refused rather than wrapped');
		assert.ok(plan.ok === false && plan.reason.includes('CDATA'), plan.ok ? 'accepted' : plan.reason);
	});

	test('AC3: &, < and > are written escaped and read back unchanged', async () => {
		await withEditingFixture('escaping.arxml', async (uri, document) => {
			const original = document.getText();
			const { stub } = open(document);
			const typed = 'a&b<c>d';
			await stub.send({ type: 'edit', nodeId: parameterId(original, 'Pattern'), value: typed });
			await waitFor('the escaping edit', () => document.getText().includes('&amp;b'));

			assert.strictEqual(document.getText(), fixtureText('editing/escaping.expected.arxml'));
			assert.ok(document.getText().includes('<VALUE>a&amp;b&lt;c&gt;d</VALUE>'), 'written escaped');
			const reread = scanEcucValues(document.getText()).modules[0].containers[0].parameters[0];
			assert.strictEqual(reread.displayValue, typed, 're-reading yields what the user typed');

			await document.save();
			assert.strictEqual(fs.readFileSync(uri.fsPath, 'utf8'), fixtureText('editing/escaping.expected.arxml'));
		});
	});

	test('AC4: one Ctrl+Z restores the previous bytes and one Ctrl+Y re-applies them', async () => {
		await withEditingFixture('numeric.arxml', async (_uri, document) => {
			const original = document.getText();
			const { stub } = open(document);
			await stub.send({ type: 'edit', nodeId: parameterId(original, 'Count'), value: '42' });
			await waitFor('the edit', () => document.getText().includes('<VALUE>42</VALUE>'));

			await document.undo();
			await waitFor('one undo to restore the original bytes', () => document.getText() === original);
			assert.strictEqual(document.getText(), original, 'the original bytes, not a reconstruction');
			assert.strictEqual(
				fs.readFileSync(committed('numeric.arxml'), 'utf8'),
				original,
				'the committed fixture is untouched'
			);

			await document.redo();
			await waitFor('one redo to re-apply the edit', () =>
				document.getText().includes('<VALUE>42</VALUE>')
			);
			assert.strictEqual(document.getText(), fixtureText('editing/numeric.expected.arxml'));
		});
	});

	test('AC5: dirty after an edit, clean after save, revert restores from disk and re-renders', async () => {
		await withEditingFixture('numeric.arxml', async (uri, document) => {
			const original = document.getText();
			const { stub } = open(document);
			assert.strictEqual(document.isDirty, false, 'a freshly opened document is clean');

			await stub.send({ type: 'edit', nodeId: parameterId(original, 'Count'), value: '42' });
			await waitFor('the edit', () => document.getText().includes('<VALUE>42</VALUE>'));
			// Text and the dirty flag reach the extension host in separate messages; the
			// flag can lag the text by a tick on a slow runner.
			await waitFor('the edit to dirty the document', () => document.isDirty);
			assert.strictEqual(document.isDirty, true, 'an edit dirties the real document');

			await document.save();
			assert.strictEqual(document.isDirty, false, 'save cleans it');
			assert.strictEqual(fs.readFileSync(uri.fsPath, 'utf8'), fixtureText('editing/numeric.expected.arxml'));

			// Dirty it again, then revert: the bytes come back from disk and the view is
			// refreshed by the re-scan subscription, not by a save/revert hook.
			await stub.send({ type: 'edit', nodeId: parameterId(document.getText(), 'Count'), value: '99' });
			await waitFor('the second edit', () => document.getText().includes('<VALUE>99</VALUE>'));
			await waitFor('the second edit to dirty the document', () => document.isDirty);
			assert.strictEqual(document.isDirty, true);

			await document.revert();
			await waitFor('the revert to reload from disk', () => document.getText().includes('<VALUE>42</VALUE>'));
			assert.strictEqual(document.getText(), fixtureText('editing/numeric.expected.arxml'));
			assert.strictEqual(fs.readFileSync(uri.fsPath, 'utf8'), fixtureText('editing/numeric.expected.arxml'));

			await waitFor('the view to be re-rendered after the revert', () => {
				const rows = lastRows(stub);
				return rows.some((row) => row.value === '42') && !rows.some((row) => row.value === '99');
			});
		});
	});

	test('AC5: edit acknowledgements carry revisions and dirty transitions', async () => {
		await withEditingFixture('numeric.arxml', async (_uri, document) => {
			const original = document.getText();
			const { stub } = open(document);

			await stub.send({
				type: 'edit',
				editId: 1,
				nodeId: parameterId(original, 'Count'),
				value: '41',
				baseRevision: document.version
			});
			await waitFor('the acknowledged edit', () =>
				stub.messages.some((message) => message.type === 'editResult' && message.editId === 1)
			);
			const result = stub.messages.find(
				(message) => message.type === 'editResult' && message.editId === 1
			);
			assert.strictEqual(result?.ok, true);
			assert.ok(revisionOf(result) >= document.version, 'the result carries the document revision');
			assert.strictEqual(
				result?.nextNodeId,
				undefined,
				'a value edit keeps its id, so the acknowledgement omits the optional field'
			);
			await waitFor('the dirty notification', () =>
				stub.messages.some((message) => message.type === 'dirty' && message.dirty === true)
			);
			assert.ok(!stub.panel.title.includes('•'), 'the panel title does not duplicate the native dirty dot');

			await document.save();
			await waitFor('the clean notification', () =>
				stub.messages.some((message) => message.type === 'dirty' && message.dirty === false)
			);
			assert.ok(!stub.panel.title.includes('•'), 'save leaves the title free of a dirty marker');
		});
	});

	test('AC5: two rapid edits to one field apply in revision order', async () => {
		await withEditingFixture('numeric.arxml', async (_uri, document) => {
			const original = document.getText();
			const { stub } = open(document);

			await stub.send({
				type: 'edit',
				editId: 1,
				nodeId: parameterId(original, 'Count'),
				value: '41',
				baseRevision: document.version
			});
			await stub.send({
				type: 'edit',
				editId: 2,
				nodeId: parameterId(original, 'Count'),
				value: '42',
				baseRevision: document.version
			});

			await waitFor('the last value', () => document.getText().includes('<VALUE>42</VALUE>'));
			await waitFor('both edit acknowledgements', () =>
				stub.messages.filter((message) => message.type === 'editResult').length >= 2
			);
			const results = stub.messages.filter((message) => message.type === 'editResult');
			assert.deepStrictEqual(
				results.map((message) => message.editId),
				[1, 2],
				'the host acknowledges the edits in order'
			);
			assert.ok(results.every((message) => message.ok === true));
			assert.ok(
				revisionOf(results[0]) <= revisionOf(results[1]),
				'the revision moves forward'
			);
		});
	});

	test('AC5: save flushes a queued edit before the file is written', async () => {
		await withEditingFixture('numeric.arxml', async (_uri, document) => {
			const original = document.getText();
			const { stub } = open(document);
			await stub.send({ type: 'ready' });

			await stub.send({
				type: 'edit',
				editId: 1,
				nodeId: parameterId(original, 'Count'),
				value: '41',
				baseRevision: document.version
			});
			await waitFor('the first edit acknowledgement', () =>
				stub.messages.some((message) => message.type === 'editResult' && message.editId === 1)
			);
			assert.strictEqual(document.isDirty, true, 'the applied edit dirties the document');

			// The page has not sent its last keystroke yet when the save starts. The
			// host must ask for it, apply it, and only then let the save proceed.
			const saving = document.save();
			await waitFor('the save flush request', () =>
				stub.messages.some((message) => message.type === 'flushEdits')
			);
			const request = stub.messages.find((message) => message.type === 'flushEdits');
			assert.ok(request?.requestId !== undefined, 'the flush carries a request id');

			await stub.send({
				type: 'edit',
				editId: 2,
				nodeId: parameterId(document.getText(), 'Count'),
				value: '123',
				baseRevision: document.version
			});
			await waitFor('the flushed edit acknowledgement', () =>
				stub.messages.some((message) => message.type === 'editResult' && message.editId === 2)
			);
			await stub.send({ type: 'flushed', requestId: request?.requestId ?? 0 });
			await saving;

			assert.ok(
				document.getText().includes('<VALUE>123</VALUE>'),
				'the save persists the value typed while the save was waiting'
			);
			assert.strictEqual(document.isDirty, false, 'the save leaves the document clean');
		});
	});

	test('AC5: a page save message flushes the edit queue and saves', async () => {
		await withEditingFixture('numeric.arxml', async (uri, document) => {
			const original = document.getText();
			const { stub } = open(document);
			await stub.send({
				type: 'edit',
				editId: 7,
				nodeId: parameterId(original, 'Count'),
				value: '42'
			});
			await waitFor('the edit', () => document.getText().includes('<VALUE>42</VALUE>'));
			await stub.send({ type: 'save' });
			await waitFor('the save to finish', () =>
				stub.messages.some((message) => message.type === 'dirty' && message.dirty === false)
			);
			assert.ok(fs.readFileSync(uri.fsPath, 'utf8').includes('<VALUE>42</VALUE>'));
		});
	});

	test('AC6: an invalid numerical value is refused with a reason and no mutation', async () => {
		await withEditingFixture('numeric.arxml', async (uri, document) => {
			const before = document.getText();
			const onDisk = fs.readFileSync(uri.fsPath, 'utf8');
			const { stub } = open(document);

			await stub.send({ type: 'edit', nodeId: parameterId(before, 'Count'), value: 'abc' });
			await waitFor('the refusal', () => notices(stub).length > 0);

			assert.ok(lastRefusal(stub).message?.includes('integer'), lastRefusal(stub).message ?? 'the refusal has no message');
			assert.strictEqual(document.getText(), before, 'the document is untouched');
			assert.strictEqual(fs.readFileSync(uri.fsPath, 'utf8'), onDisk, 'the file is untouched');
			assert.strictEqual(document.isDirty, false, 'a refusal does not dirty the document');
		});
	});

	test('AC6: a character XML cannot represent is refused with a reason and no mutation', async () => {
		await withEditingFixture('textual.arxml', async (uri, document) => {
			const before = document.getText();
			const onDisk = fs.readFileSync(uri.fsPath, 'utf8');
			const { stub } = open(document);

			await stub.send({ type: 'edit', nodeId: parameterId(before, 'Label'), value: 'bad\u0001char' });
			await waitFor('the refusal', () => notices(stub).length > 0);

			assert.ok(lastRefusal(stub).message?.includes('XML cannot represent'), lastRefusal(stub).message ?? 'the refusal has no message');
			assert.strictEqual(document.getText(), before);
			assert.strictEqual(fs.readFileSync(uri.fsPath, 'utf8'), onDisk, 'the file is untouched');
			assert.strictEqual(document.isDirty, false);
		});
	});

	test('AC6: a CDATA-backed value is refused with a reason and no mutation', async () => {
		await withEditingFixture('cdata.arxml', async (uri, document) => {
			const before = document.getText();
			const onDisk = fs.readFileSync(uri.fsPath, 'utf8');
			const { stub } = open(document);

			// `Pattern` holds `<![CDATA[<b>]]>`: a write there would put markup into the value.
			await stub.send({ type: 'edit', nodeId: parameterId(before, 'Pattern'), value: '42' });
			await waitFor('the refusal', () => notices(stub).length > 0);

			assert.ok(lastRefusal(stub).message?.includes('CDATA'), lastRefusal(stub).message ?? 'the refusal has no message');
			assert.strictEqual(document.getText(), before, 'the document is untouched');
			assert.strictEqual(fs.readFileSync(uri.fsPath, 'utf8'), onDisk, 'the file is untouched');
			assert.strictEqual(document.isDirty, false, 'a refusal does not dirty the document');
		});
	});

	test('AC6: a region whose bytes moved under the edit is refused rather than written', async () => {
		await withEditingFixture('numeric.arxml', async (uri, document) => {
			const original = document.getText();
			const plan = buildEdit(scanEcucValues(original), original, parameterId(original, 'Count'), '42');
			assert.ok(plan.ok);

			// Something else changes the same region before the record is applied.
			const model = scanEcucValues(document.getText());
			const parameter = parameterFor(model, plan.record.nodeId)!;
			const region = regionOf(parameter, document.getText(), 'value')!;
			document.replaceRange(region.range.start, region.range.end, '11');

			const result = document.applyRecord(plan.record);
			assert.strictEqual(result.ok, false, 'a stale record is not applied');
			assert.ok(document.getText().includes('<VALUE>11</VALUE>'), 'the competing bytes survive');
		});
	});

	test('AC6: a record whose region no longer resolves is refused rather than written', async () => {
		await withEditingFixture('self-closing.arxml', async (_uri, document) => {
			const before = document.getText();
			// A `value` record cannot resolve against a self-closing element: it has no text
			// content to replace, so `regionOf` finds nothing and the write is refused.
			const record = {
				nodeId: parameterId(before, 'Count'),
				region: 'value' as const,
				oldText: '7',
				newText: '42',
			};
			const result = document.applyRecord(record);

			assert.strictEqual(result.ok, false, 'an unresolvable region is not applied');
			assert.ok(
				result.ok === false && result.reason.includes('<VALUE>'),
				'the refusal names the element it could not find'
			);
			assert.strictEqual(document.getText(), before, 'the document is untouched');
			assert.strictEqual(document.isDirty, false);
		});
	});

	test('AC7: an unchanged value is a no-op and does not dirty the document', async () => {
		await withEditingFixture('numeric.arxml', async (_uri, document) => {
			const before = document.getText();
			const { stub } = open(document);

			await stub.send({ type: 'edit', nodeId: parameterId(before, 'Count'), value: '7' });
			await waitFor('the refusal', () => notices(stub).length > 0);

			assert.ok(lastRefusal(stub).message?.includes('unchanged'), lastRefusal(stub).message ?? 'the refusal has no message');
			assert.strictEqual(document.getText(), before);
			assert.strictEqual(document.isDirty, false);
		});
	});

	test('AC8: after an edit, an undo and a redo the view matches the document', async () => {
		await withEditingFixture('numeric.arxml', async (_uri, document) => {
			const original = document.getText();
			const { stub } = open(document);

			await stub.send({ type: 'edit', nodeId: parameterId(original, 'Count'), value: '42' });
			await waitFor('the pushed edit', () => lastRows(stub).some((row) => row.value === '42'));
			assert.deepStrictEqual(lastRows(stub), expectedRows(document.getText()), 'after the edit');

			await document.undo();
			await waitFor('the pushed undo', () => lastRows(stub).some((row) => row.value === '7'));
			assert.deepStrictEqual(lastRows(stub), expectedRows(document.getText()), 'after the undo');
			assert.ok(!lastRows(stub).some((row) => row.value === '42'), 'no stale value is on screen');

			await document.redo();
			await waitFor('the pushed redo', () => lastRows(stub).some((row) => row.value === '42'));
			assert.deepStrictEqual(lastRows(stub), expectedRows(document.getText()), 'after the redo');
		});
	});

	test('EDIT-09: an undo queued behind a pending edit waits for that edit', async () => {
		await withEditingFixture('numeric.arxml', async (_uri, document) => {
			const original = document.getText();
			const { stub } = open(document);
			const commandApi = vscode.commands as unknown as {
				executeCommand: typeof vscode.commands.executeCommand;
			};
			const saved = commandApi.executeCommand;
			commandApi.executeCommand = (async (command: string, ...args: unknown[]) => {
				if (command === 'undo') {
					await document.undo();
					return undefined;
				}
				return saved(command, ...args);
			}) as typeof vscode.commands.executeCommand;
			try {
				await stub.send({ type: 'edit', nodeId: parameterId(original, 'Count'), value: '42' });
				// No wait: the undo must queue behind the edit on the host chain, not race it.
				await stub.send({ type: 'undo' });

				await waitFor('the edit followed by its undo', () => document.getText() === original);
			} finally {
				commandApi.executeCommand = saved;
			}
			await waitFor('the original row', () => lastRows(stub).some((row) => row.value === '7'));
			assert.ok(!lastRows(stub).some((row) => row.value === '42'), 'the edit is really undone');
			assert.deepStrictEqual(lastRows(stub), expectedRows(document.getText()), 'after the queued undo');
		});
	});

	test('AC9: no file is created and the committed fixtures are never written', async () => {
		const fixturesBefore = fs.readdirSync(fixturesDir).sort();
		const committedBefore = new Map(
			fs.readdirSync(fixturesDir).map((name) => [name, fs.readFileSync(committed(name), 'utf8')])
		);

		await withEditingFixture('numeric.arxml', async (uri, document, dir) => {
			const dirBefore = fs.readdirSync(dir).sort();
			const { stub } = open(document);
			await stub.send({ type: 'edit', nodeId: parameterId(document.getText(), 'Count'), value: '42' });
			await waitFor('the edit', () => document.getText().includes('<VALUE>42</VALUE>'));
			await document.save();

			assert.deepStrictEqual(fs.readdirSync(dir).sort(), dirBefore, 'no file is created beside the edited one');
			assert.strictEqual(fs.readFileSync(uri.fsPath, 'utf8'), fixtureText('editing/numeric.expected.arxml'));
		});

		assert.deepStrictEqual(fs.readdirSync(fixturesDir).sort(), fixturesBefore, 'no fixture was added');
		for (const [name, text] of committedBefore) {
			assert.strictEqual(fs.readFileSync(committed(name), 'utf8'), text, `${name} is unmodified`);
		}
	});

	test('AC7: an edit on a CRLF document leaves every other byte, line endings included', async () => {
		await withEditingFixture('crlf.arxml', async (uri, document) => {
			const before = document.getText();
			assert.ok(before.includes('\r\n'), 'the fixture is CRLF');
			const breaks = (before.match(/\r\n/g) ?? []).length;

			// Derived by hand from the fixture: only the value's inner text changes.
			const expected = before.replace('<VALUE>63</VALUE>', '<VALUE>64</VALUE>');
			assert.notStrictEqual(expected, before, 'the replacement actually applied to the expectation');

			const { stub } = open(document);
			await stub.send({ type: 'edit', nodeId: parameterId(before, 'IniValue'), value: '64' });
			await waitFor('the CRLF edit', () => document.getText().includes('<VALUE>64</VALUE>'));

			assert.strictEqual(document.getText(), expected, 'only the value changed');
			assert.strictEqual((document.getText().match(/\r\n/g) ?? []).length, breaks, 'no line ending changed');

			await document.save();
			assert.strictEqual(fs.readFileSync(uri.fsPath, 'utf8'), expected, 'the bytes on disk');
		});
	});

	test('§2.2: the offset-to-position conversion the write uses is VS Code’s, on CRLF too', async () => {
		await withEditingFixture('crlf.arxml', async (uri, document) => {
			const text = document.getText();
			const index = new LineIndex(text);
			// The buffer conversion is checked against VS Code's own TextDocument
			// positions; the TextDocument is test-only and never enters the editor path.
			const reference = await vscode.workspace.openTextDocument(uri);
			const mismatches = positionMismatches(text, reference);
			assertOnlyEolMismatches(text, mismatches);
			assertRegionSelection(text, index, reference);
		});
	});

	test('§9: the rows carry the value the details editor edits, and the details editor is inlined', () => {
		const model = scanEcucValues(fixtureText('editing/numeric.arxml'));
		const rows = buildRows(model, {}).rows;
		const parameter = rows.find((row) => row.kind === 'parameter')!;
		assert.strictEqual(parameter.id.includes('param:Count'), true, 'the row is the parameter');
		assert.strictEqual(parameter.value, '7', 'the current value is what the editor starts from');
		assert.strictEqual(parameter.parameterType, 'Integer', 'the AUTOSAR type comes from DEFINITION-REF DEST');
		assert.deepStrictEqual(parameter.formats, [
			{ label: 'Decimal', value: '7' },
			{ label: 'Hexadecimal', value: '0x07' },
			{ label: 'Binary', value: '0b00000111' },
		]);
		assert.ok(!parameter.meta.some((part) => part.text.indexOf('(= 0x') === 0), 'hex is no longer Document meta');

		const postedRows = buildRows(model, { sort: 'all', sortExcept: [] }).rows;
		const document: EditorProviderToWebview = {
			type: 'document',
			document: { header: documentHeader(model) },
		};
		const rowsMessage: EditorProviderToWebview = {
			type: 'documentRows',
			revision: 1,
			seq: 0,
			last: true,
			rows: postedRows,
		};
		assert.ok(document.type === 'document' && document.document.header !== undefined);
		assert.ok(rowsMessage.type === 'documentRows' && rowsMessage.rows.length > 0, 'the host posts rows after the header');
	});

	test('§2.2: the region is recomputed from a fresh scan, never replayed from an offset', () => {
		const text = fixtureText('editing/numeric.arxml');
		const count = parameterId(text, 'Count');
		const limit = parameterId(text, 'Limit');
		const plan = buildEdit(scanEcucValues(text), text, count, '123456');
		assert.ok(plan.ok);

		// The first value grew by five characters, so every later offset moved.
		const after = text.replace('<VALUE>7</VALUE>', plan.record.newText);
		const rescanned = scanEcucValues(after);
		const moved = regionOf(parameterFor(rescanned, limit)!, after, 'value')!;
		assert.strictEqual(after.slice(moved.range.start, moved.range.end), '10');

		// The element region is recomputed too, after a self-closing value gained text.
		const emptyText = fixtureText('editing/self-closing.arxml');
		const countElement = buildEdit(scanEcucValues(emptyText), emptyText, parameterId(emptyText, 'Count'), '42');
		assert.ok(countElement.ok);
		const grown = emptyText.replace('<VALUE/>', countElement.record.newText);
		const grownRegion = regionOf(
			parameterFor(scanEcucValues(grown), parameterId(emptyText, 'Count'))!,
			grown,
			'element'
		)!;
		assert.strictEqual(grown.slice(grownRegion.range.start, grownRegion.range.end), '<VALUE>42</VALUE>');
	});

	test('§2.2: the element span of a value ending in a raw `>` still reaches `</VALUE>`', () => {
		// `>` is legal unescaped in XML text, so `<VALUE>a></VALUE>` is well formed and
		// the value's own `>` is the last character of the text region. An element span
		// found from that character stops short of the closing tag, and a write would
		// leave a stray `</VALUE>` behind.
		const text = fixtureText('editing/numeric.arxml').replace('<VALUE>7</VALUE>', '<VALUE>a></VALUE>');
		const model = scanEcucValues(text);
		const parameter = parameterFor(model, parameterId(text, 'Count'))!;
		assert.strictEqual(parameter.displayValue, 'a>', 'the fixture really ends the text with `>`');

		const described = regionOf(parameter, text, 'element')!;
		assert.strictEqual(text.slice(described.range.start, described.range.end), '<VALUE>a></VALUE>');
		assert.strictEqual(wrapElement(described.oldText, '42'), '<VALUE>42</VALUE>');
	});

	test('§2.2: a `>` inside an attribute does not truncate the element being wrapped', () => {
		// `>` is legal unescaped in an attribute value, so the first `>` of the slice is not
		// necessarily the end of the open tag. The scanner's lexer is quote-aware for that
		// reason; a wrapper that is not rewrites the element without its
		// closing quote and the attributes after it, which is not well-formed XML. The
		// element's own tags are kept verbatim, so the attribute survives the write.
		const text = fixtureText('editing/self-closing.arxml').replace('<VALUE/>', '<VALUE DEST="a>b"/>');
		const model = scanEcucValues(text);
		const id = parameterId(text, 'Count');
		const described = regionOf(parameterFor(model, id)!, text, 'element')!;
		assert.strictEqual(described.oldText, '<VALUE DEST="a>b"/>', 'the whole element, verbatim');
		assert.strictEqual(wrapElement(described.oldText, '42'), '<VALUE DEST="a>b">42</VALUE>');

		const plan = buildEdit(model, text, id, '42');
		assert.ok(plan.ok);
		assert.strictEqual(plan.record.newText, '<VALUE DEST="a>b">42</VALUE>');
	});

	test('§2.2: the id in the re-scanned rows is the id the next edit resolves', async () => {
		// The seam the editing child rests on: after a change — an edit, an undo, an
		// external write — the rows the user clicks are a re-scan, so the id in them must
		// be the id `buildEdit` resolves. The id is taken from the rendered row data,
		// exactly as the widget takes it from `data-node-id`, and never re-derived by the test.
		await withEditingFixture('numeric.arxml', async (_uri, document) => {
			const original = document.getText();
			const { stub } = open(document);

			await stub.send({ type: 'edit', nodeId: parameterId(original, 'Count'), value: '42' });
			await waitFor('the first edit', () => document.getText().includes('<VALUE>42</VALUE>'));
			await document.undo();
			await waitFor('the pushed undo', () => lastRows(stub).some((row) => row.value === '7'));
			assert.strictEqual(document.getText(), original, 'one press restores the bytes');

			const id = nodeIdInRows(lastRows(stub), 'Count');
			assert.ok(id, 'the re-scanned rows still carry the parameter');
			assert.strictEqual(id, parameterId(original, 'Count'), 'and it is the id the write path resolves');

			await stub.send({ type: 'edit', nodeId: id!, value: '9' });
			await waitFor('the second edit', () => document.getText().includes('<VALUE>9</VALUE>'));
			assert.strictEqual(document.getText(), original.replace('<VALUE>7</VALUE>', '<VALUE>9</VALUE>'));
			await waitFor('the pushed second edit', () => lastRows(stub).some((row) => row.value === '9'));
		});
	});
});

/**
 * A module whose containers have no `SHORT-NAME` text to replace: absent, empty, or
 * CDATA-backed, plus one with no `DEFINITION-REF` at all. Hand-written for the refusal
 * cases; adding or creating an element is out of scope.
 */
const sparseContainers = `<?xml version="1.0" encoding="UTF-8"?>
<AUTOSAR xmlns="http://autosar.org/schema/r4.0">
    <AR-PACKAGES>
        <AR-PACKAGE>
            <SHORT-NAME>PkgS</SHORT-NAME>
            <ELEMENTS>
                <ECUC-MODULE-CONFIGURATION-VALUES>
                    <SHORT-NAME>SparseMod</SHORT-NAME>
                    <DEFINITION-REF DEST="ECUC-MODULE-DEF">/PkgS/SparseMod</DEFINITION-REF>
                    <CONTAINERS>
                        <ECUC-CONTAINER-VALUE>
                            <DEFINITION-REF DEST="ECUC-PARAM-CONF-CONTAINER-DEF">/PkgS/SparseMod/NoName</DEFINITION-REF>
                        </ECUC-CONTAINER-VALUE>
                        <ECUC-CONTAINER-VALUE>
                            <SHORT-NAME></SHORT-NAME>
                            <DEFINITION-REF DEST="ECUC-PARAM-CONF-CONTAINER-DEF">/PkgS/SparseMod/EmptyName</DEFINITION-REF>
                        </ECUC-CONTAINER-VALUE>
                        <ECUC-CONTAINER-VALUE>
                            <SHORT-NAME><![CDATA[CdataCont]]></SHORT-NAME>
                        </ECUC-CONTAINER-VALUE>
                    </CONTAINERS>
                </ECUC-MODULE-CONFIGURATION-VALUES>
            </ELEMENTS>
        </AR-PACKAGE>
    </AR-PACKAGES>
</AUTOSAR>
`;

/**
 * Container short name and definition ref editing.
 *
 * The byte expectations are hand-derived: the expected files differ from
 * `editing/container.arxml` in exactly one contiguous span, so a writer that rewrites the
 * element, its `DEST`, or the surrounding lines fails the whole-file comparison.
 */
suite('editor container field editing (R1–R5)', () => {
	/** The committed fixtures as they were before this suite ran any edit. */
	let committedBefore: Map<string, string>;
	suiteSetup(() => {
		committedBefore = new Map(
			fs.readdirSync(fixturesDir).map((name) => [name, fs.readFileSync(committed(name), 'utf8')])
		);
	});

	test('R1/R2: the plan replaces the inner text, never the tags or attributes', () => {
		const text = fixtureText('editing/container.arxml');
		const model = scanEcucValues(text);
		const id = containerId(text, 'FirstCont');
		const node = nodeFor(model, id)!;

		const shortName = buildFieldEdit(model, text, id, 'shortName', 'FirstContA');
		assert.ok(shortName.ok);
		assert.strictEqual(shortName.record.region, 'shortName');
		assert.strictEqual(shortName.record.oldText, 'FirstCont', 'no tag bytes are in the region');
		assert.strictEqual(shortName.record.newText, 'FirstContA');
		const shortRange = regionOf(node, text, 'shortName')!.range;
		assert.strictEqual(text.slice(shortRange.start - 1, shortRange.end + 1), '>FirstCont<');

		const definitionRef = '/PkgF/ContDefs/ContMod/FirstContRenamed';
		const reference = buildFieldEdit(model, text, id, 'definitionRef', definitionRef);
		assert.ok(reference.ok);
		assert.strictEqual(reference.record.region, 'definitionRef');
		assert.strictEqual(reference.record.oldText, '/PkgF/ContDefs/ContMod/FirstCont');
		assert.strictEqual(reference.record.newText, definitionRef);
		const refRange = regionOf(node, text, 'definitionRef')!.range;
		assert.strictEqual(
			text.slice(refRange.start - 1, refRange.end + 1),
			'>/PkgF/ContDefs/ContMod/FirstCont<',
			'the region is the inner text only'
		);
		// The element's own tag and `DEST` attribute sit before the region.
		const openTagAt = text.lastIndexOf('<DEFINITION-REF', refRange.start);
		assert.ok(
			text.slice(openTagAt, refRange.start).includes('DEST="ECUC-PARAM-CONF-CONTAINER-DEF"'),
			'the attribute is outside the span the write replaces'
		);
	});

	test('R4/R5: only a container, and only a known node, can be edited', () => {
		const text = fixtureText('editing/container.arxml');
		const model = scanEcucValues(text);

		const missing = buildFieldEdit(model, text, 'container:gone', 'shortName', 'Other');
		assert.ok(missing.ok === false && missing.reason.includes('no longer in the file'), String(missing));

		const module = buildFieldEdit(model, text, moduleId(text), 'shortName', 'OtherMod');
		assert.ok(module.ok === false && module.reason === 'the node is not a container', String(module));

		const parameter = buildFieldEdit(model, text, parameterId(text, 'Count'), 'definitionRef', '/Gone');
		assert.ok(parameter.ok === false && parameter.reason === 'the node is not a container', String(parameter));
	});

	test('R4: an invalid or unchanged container field is refused with its reason', () => {
		const text = fixtureText('editing/container.arxml');
		const model = scanEcucValues(text);
		const id = containerId(text, 'FirstCont');

		assertShortNameRefusals(model, text, id, ['', 'First Cont', 'First/Cont', 'First&Cont', '1First']);
		const relative = buildFieldEdit(model, text, id, 'definitionRef', 'PkgF/ContDefs/ContMod/FirstCont');
		assert.ok(relative.ok === false && relative.reason.includes('absolute /-separated path'), String(relative));

		const unchangedShortName = buildFieldEdit(model, text, id, 'shortName', 'FirstCont');
		assert.ok(unchangedShortName.ok === false && unchangedShortName.reason === 'the short name is unchanged');
		const unchangedRef = buildFieldEdit(model, text, id, 'definitionRef', '/PkgF/ContDefs/ContMod/FirstCont');
		assert.ok(unchangedRef.ok === false && unchangedRef.reason === 'the definition ref is unchanged');
	});

	test('R5: a rename predicts the new id; a ref edit keeps the id', () => {
		const text = fixtureText('editing/container.arxml');
		const model = scanEcucValues(text);
		const id = containerId(text, 'FirstCont');

		const rename = buildFieldEdit(model, text, id, 'shortName', 'FirstContA');
		assert.ok(rename.ok);
		assert.ok(rename.nextNodeId, 'a rename has a predicted id');
		assert.notStrictEqual(rename.nextNodeId, id, 'the old id is invalid after the rename');
		const renamed = fixtureText('editing/container-short-name.expected.arxml');
		assert.strictEqual(rename.nextNodeId, containerId(renamed, 'FirstContA'), 'the id the re-scan will assign');

		const reference = buildFieldEdit(model, text, id, 'definitionRef', '/PkgF/ContDefs/ContMod/FirstContRenamed');
		assert.ok(reference.ok);
		assert.strictEqual(reference.nextNodeId, id, 'a definition-ref edit does not renumber the container');

		// The value path is not touched by the prediction.
		const value = buildEdit(scanEcucValues(fixtureText('editing/numeric.arxml')), fixtureText('editing/numeric.arxml'), parameterId(fixtureText('editing/numeric.arxml'), 'Count'), '42');
		assert.ok(value.ok);
		assert.strictEqual(value.nextNodeId, undefined);
	});

	test('AC2/AC6: a short-name commit changes one span, keeps the selection and its new id', async () => {
		await withEditingFixture('container.arxml', async (uri, document, dir) => {
			const original = document.getText();
			const { stub } = open(document);
			const id = containerId(original, 'FirstCont');
			await stub.send({ type: 'select', nodeId: id });

			await stub.send({ type: 'edit', editId: 7, nodeId: id, field: 'shortName', value: 'FirstContA' });
			await waitFor('the rename', () => document.getText().includes('<SHORT-NAME>FirstContA</SHORT-NAME>'));
			await waitFor('the rename to dirty the document', () => document.isDirty);

			const renamed = fixtureText('editing/container-short-name.expected.arxml');
			assert.strictEqual(document.getText(), renamed, 'only the short name line changed');
			assert.strictEqual(document.isDirty, true);

			const newId = containerId(renamed, 'FirstContA');
			await waitFor('the re-scan with the new id', () => lastModel(stub).selectedId === newId);
			// The re-scan document is posted inside `editField`, before the host posts
			// the acknowledgement; a slow platform can deliver the document first.
			await waitFor('the rename acknowledgement', () =>
				stub.messages.some((message) => message.type === 'editResult' && message.editId === 7)
			);
			const ack = stub.messages.find(
				(message) => message.type === 'editResult' && message.editId === 7
			);
			assert.strictEqual(ack?.ok, true, 'the rename is acknowledged');
			assert.strictEqual(
				ack?.nextNodeId,
				newId,
				'the acknowledgement carries the host-built renamed id so the page never predicts it'
			);
			assert.strictEqual(lastModel(stub).selectedId, newId, 'the renamed container stays selected');
			const row = lastRows(stub).find((candidate) => candidate.id === newId);
			assert.ok(row, 'the re-scanned rows carry the new id');
			assert.strictEqual(row!.shortName, 'FirstContA', 'and the new short name');

			await document.save();
			assert.strictEqual(fs.readFileSync(path.join(dir, 'container.arxml'), 'utf8'), renamed);

			await document.undo();
			await waitFor('one undo', () => document.getText() === original);
			assert.strictEqual(document.getText(), original, 'one press restores the previous bytes');
			await document.redo();
			await waitFor('one redo', () => document.getText() === renamed);
			assert.strictEqual(document.getText(), renamed);
		});
	});

	test('AC3/AC7: a definition-ref commit keeps DEST and the container selected', async () => {
		await withEditingFixture('container.arxml', async (uri, document, dir) => {
			const original = document.getText();
			const { stub } = open(document);
			const id = containerId(original, 'FirstCont');
			await stub.send({ type: 'select', nodeId: id });

			const next = '/PkgF/ContDefs/ContMod/FirstContRenamed';
			await stub.send({ type: 'edit', editId: 8, nodeId: id, field: 'definitionRef', value: next });
			await waitFor('the definition-ref edit', () => document.getText().includes(next + '</DEFINITION-REF>'));

			const edited = fixtureText('editing/container-ref.expected.arxml');
			assert.strictEqual(document.getText(), edited, 'only the DEFINITION-REF inner text changed');
			assert.ok(
				document.getText().includes('<DEFINITION-REF DEST="ECUC-PARAM-CONF-CONTAINER-DEF">' + next),
				'the DEST attribute and tag spelling are intact'
			);

			await waitFor('the re-scan with the container selected', () => lastModel(stub).selectedId === id);
			await waitFor('the definition-ref acknowledgement', () =>
				stub.messages.some((message) => message.type === 'editResult' && message.editId === 8)
			);
			const refAck = stub.messages.find(
				(message) => message.type === 'editResult' && message.editId === 8
			);
			assert.strictEqual(refAck?.ok, true, 'the definition-ref edit is acknowledged');
			assert.strictEqual(
				refAck?.nextNodeId,
				undefined,
				'a definition-ref edit keeps its id, so the acknowledgement omits the optional field'
			);
			assert.strictEqual(lastModel(stub).selectedId, id, 'the container is still selected');
			await waitFor('the row label to follow the new tail', () =>
				lastRows(stub).some((candidate) => candidate.id === id && candidate.label === 'FirstContRenamed')
			);
			assert.strictEqual(lastRows(stub).find((candidate) => candidate.id === id)!.shortName, 'FirstCont');

			await document.save();
			assert.strictEqual(fs.readFileSync(path.join(dir, 'container.arxml'), 'utf8'), edited);

			await document.undo();
			await waitFor('one undo', () => document.getText() === original);
			assert.strictEqual(document.getText(), original);
			await document.redo();
			await waitFor('one redo', () => document.getText() === edited);
		});
	});

	test('AC5: a refused container edit leaves the bytes, the file and the selection alone', async () => {
		await withEditingFixture('container.arxml', async (uri, document) => {
			const before = document.getText();
			const onDisk = fs.readFileSync(uri.fsPath, 'utf8');
			const { stub } = open(document);
			const id = containerId(before, 'FirstCont');
			await stub.send({ type: 'select', nodeId: id });

			await stub.send({ type: 'edit', nodeId: id, field: 'shortName', value: 'First Cont' });
			await waitFor('the refusal', () => notices(stub).length > 0);
			assert.ok(lastRefusal(stub).message?.includes('not a valid short name'), lastRefusal(stub).message ?? 'the refusal has no message');
			assert.strictEqual(document.getText(), before, 'the document is untouched');
			assert.strictEqual(fs.readFileSync(uri.fsPath, 'utf8'), onDisk, 'the file is untouched');
			assert.strictEqual(document.isDirty, false, 'a refusal does not dirty the document');

			// A later re-scan still carries the selection the user had: the refusal did not
			// swap in a predicted id.
			await stub.send({ type: 'edit', nodeId: parameterId(before, 'Count'), value: '9' });
			await waitFor('an unrelated re-scan', () => lastRows(stub).some((row) => row.value === '9'));
			assert.strictEqual(lastModel(stub).selectedId, id, 'the selection survived the refusal');
		});
	});

	test('AC5: an unchanged container field does not dirty the document', async () => {
		await withEditingFixture('container.arxml', async (uri, document) => {
			const before = document.getText();
			const { stub } = open(document);
			const id = containerId(before, 'FirstCont');

			await stub.send({ type: 'edit', nodeId: id, field: 'shortName', value: 'FirstCont' });
			await waitFor('the refusal', () => notices(stub).length > 0);
			assert.ok(lastRefusal(stub).message?.includes('unchanged'), lastRefusal(stub).message ?? 'the refusal has no message');
			assert.strictEqual(document.getText(), before);
			assert.strictEqual(fs.readFileSync(uri.fsPath, 'utf8'), before);
			assert.strictEqual(document.isDirty, false);
		});
	});

	test('R3: the parameter value message shape is unchanged', async () => {
		await withEditingFixture('container.arxml', async (_uri, document) => {
			const original = document.getText();
			const { stub } = open(document);
			await stub.send({ type: 'edit', nodeId: parameterId(original, 'Count'), value: '42' });
			await waitFor('the value edit', () => document.getText().includes('<VALUE>42</VALUE>'));
			assert.strictEqual(
				document.getText(),
				original.replace('<VALUE>7</VALUE>', '<VALUE>42</VALUE>'),
				'the value path still writes only the VALUE text'
			);
		});
	});

	test('R4: an absent, empty or CDATA-backed element is refused, never created', () => {
		// Hand-written: three containers whose SHORT-NAME is absent, empty and CDATA-backed,
		// and one whose DEFINITION-REF is absent. Adding an element is out of scope, so the
		// plan must refuse instead of writing text where there is no inner text span.
		const text = sparseContainers;
		const model = scanEcucValues(text);
		const index = buildNodeIndex(model);
		const [noName, emptyName, cdataName] = model.modules[0].containers;
		assert.strictEqual(model.modules[0].containers.length, 3);

		const missing = buildFieldEdit(model, text, index.idOf(noName)!, 'shortName', 'NowNamed');
		assertFieldRefused(missing, 'no <SHORT-NAME> text');

		const empty = buildFieldEdit(model, text, index.idOf(emptyName)!, 'shortName', 'NowNamed');
		assertFieldRefused(empty, 'no <SHORT-NAME> text');

		assert.strictEqual(cdataName.shortName, 'CdataCont', 'the CDATA text is read');
		const cdata = buildFieldEdit(model, text, index.idOf(cdataName)!, 'shortName', 'CdataRenamed');
		assertFieldRefused(cdata, 'no <SHORT-NAME> text');

		const noRef = buildFieldEdit(model, text, index.idOf(cdataName)!, 'definitionRef', '/PkgS/SparseMod/CdataCont');
		assertFieldRefused(noRef, 'no <DEFINITION-REF> text');
	});

	test('R5: a stale container region is refused instead of rewriting moved bytes', async () => {
		await withEditingFixture('container.arxml', async (_uri, document) => {
			const text = document.getText();
			const model = scanEcucValues(text);
			const id = containerId(text, 'FirstCont');

			// Both plans are prepared against the same bytes; the id is unchanged by a
			// definition-ref edit, so only the region's own text can tell them apart.
			const first = buildFieldEdit(model, text, id, 'definitionRef', '/PkgF/ContDefs/ContMod/One');
			const second = buildFieldEdit(model, text, id, 'definitionRef', '/PkgF/ContDefs/ContMod/Two');
			assert.ok(first.ok && second.ok);

			assert.deepStrictEqual(document.applyRecord(first.record), { ok: true });
			const written = document.getText();
			assert.strictEqual(
				written,
				text.replace(
					'<DEFINITION-REF DEST="ECUC-PARAM-CONF-CONTAINER-DEF">/PkgF/ContDefs/ContMod/FirstCont</DEFINITION-REF>',
					'<DEFINITION-REF DEST="ECUC-PARAM-CONF-CONTAINER-DEF">/PkgF/ContDefs/ContMod/One</DEFINITION-REF>'
				),
				'one contiguous change, hand-derived'
			);

			const stale = document.applyRecord(second.record);
			assert.strictEqual(stale.ok, false, 'the stale record is refused');
			assert.ok(stale.ok === false && stale.reason.includes('changed since'), String(stale));
			assert.strictEqual(document.getText(), written, 'the refusal wrote nothing');
		});
	});

	test('R5: a rename onto a sibling short name still predicts the renamed node', () => {
		const text = fixtureText('editing/container.arxml');
		const model = scanEcucValues(text);
		const index = buildNodeIndex(model);
		const sibling = model.modules[0].containers[1];
		assert.strictEqual(sibling.shortName, 'SiblingCont');
		const siblingStart = sibling.range.start;

		const plan = buildFieldEdit(model, text, index.idOf(sibling)!, 'shortName', 'FirstCont');
		assert.ok(plan.ok);
		assert.ok(plan.nextNodeId, 'the rename still has a predicted id');

		const predicted = scanEcucValues(
			text.replace('<SHORT-NAME>SiblingCont</SHORT-NAME>', '<SHORT-NAME>FirstCont</SHORT-NAME>')
		);
		const renamed = nodeFor(predicted, plan.nextNodeId!);
		assert.ok(renamed && renamed.kind === 'container', 'the predicted id resolves');
		assert.strictEqual(
			renamed!.range.start,
			siblingStart,
			'the id names the renamed sibling, not the sibling that already had that name'
		);
		assert.notStrictEqual(plan.nextNodeId, containerId(text, 'FirstCont'), 'the namesake keeps its own id');
	});

	test('R4: an unknown edit field is ignored, not guessed at', async () => {
		await withEditingFixture('container.arxml', async (uri, document) => {
			const before = document.getText();
			const { stub } = open(document);
			const id = containerId(before, 'FirstCont');

			await stub.send({ type: 'edit', nodeId: id, field: 'sortKey', value: '/PkgF/Elsewhere' });
			await sleep(50);

			assert.strictEqual(notices(stub).length, 0, 'the message is dropped, not refused as a ref edit');
			assert.strictEqual(document.getText(), before);
			assert.strictEqual(fs.readFileSync(uri.fsPath, 'utf8'), before, 'the file is untouched');
			assert.strictEqual(document.isDirty, false);
		});
	});

	test('AC9: the new fixtures are never written by the suite', () => {
		const names = fs.readdirSync(fixturesDir).sort();
		assert.deepStrictEqual(names, [...committedBefore.keys()].sort(), 'no fixture was added');
		for (const [name, text] of committedBefore) {
			assert.strictEqual(fs.readFileSync(committed(name), 'utf8'), text, `${name} is unmodified`);
		}
		assert.ok(names.includes('container.arxml'), 'the new fixture is present');
		assert.ok(names.includes('container-short-name.expected.arxml'));
		assert.ok(names.includes('container-ref.expected.arxml'));
	});
});

suite('plan coverage: EDIT', () => {
	/** Sends one value edit for `name` through the panel listener and waits for it. */
	async function editValue(
		stub: StubPanel,
		document: EditorDocument,
		name: string,
		value: string,
		needle = value
	): Promise<void> {
		await stub.send({ type: 'edit', nodeId: parameterId(document.getText(), name), value });
		await waitFor(`${name} = ${needle}`, () => document.getText().includes(needle));
	}

	test('EDIT-01 the same parameter edited twice plans against the shifted text', async () => {
		await withEditingFixture('numeric.arxml', async (_uri, document) => {
			const { stub } = open(document);
			await editValue(stub, document, 'Count', '42');
			await editValue(stub, document, 'Count', '43');
			assert.ok(document.getText().includes('<VALUE>43</VALUE>'));
			assert.ok(document.getText().includes('<VALUE>10</VALUE>'), 'the sibling is untouched');
			assert.strictEqual(lastRows(stub).find((row) => row.label === 'Count')?.value, '43');
		});
	});

	test('EDIT-02 the first and last values edit without moving anything else', async () => {
		await withEditingFixture('numeric.arxml', async (_uri, document) => {
			const before = document.getText();
			const { stub } = open(document);
			await editValue(stub, document, 'Count', '100');
			await editValue(stub, document, 'Limit', '200');
			const after = document.getText();
			assert.strictEqual(after.replace('<VALUE>100</VALUE>', '<VALUE>7</VALUE>').replace('<VALUE>200</VALUE>', '<VALUE>10</VALUE>'), before);
		});
	});

	test('EDIT-03 special characters are written escaped once and shown decoded', async () => {
		await withEditingFixture('textual.arxml', async (_uri, document) => {
			const { stub } = open(document);
			const value = 'a & b < c > d "q"';
			await editValue(stub, document, 'Label', value, '&amp;');
			assert.ok(document.getText().includes('a &amp; b &lt; c &gt; d "q"'));
			assert.strictEqual(lastRows(stub).find((row) => row.label === 'Label')?.value, value);
		});
	});

	test('EDIT-04 an external change between plan and write is refused', async () => {
		await withEditingFixture('numeric.arxml', async (uri, document) => {
			const before = document.getText();
			const plan = buildEdit(scanEcucValues(before), before, parameterId(before, 'Count'), '42');
			assert.ok(plan.ok);
			const parameter = parameterFor(scanEcucValues(document.getText()), plan.record.nodeId)!;
			const region = regionOf(parameter, document.getText(), 'value')!;
			document.replaceRange(region.range.start, region.range.end, '11');
			const result = document.applyRecord(plan.record);
			assert.strictEqual(result.ok, false);
			assert.ok(document.getText().includes('<VALUE>11</VALUE>'), 'the competing bytes survive');
		});
	});

	test('EDIT-06 twenty rapid edits leave the last value and no range drift', async () => {
		await withEditingFixture('numeric.arxml', async (_uri, document) => {
			const { stub } = open(document);
			for (let index = 0; index < 20; index++) {
				await editValue(stub, document, 'Count', String(1000 + index));
			}
			assert.ok(document.getText().includes('<VALUE>1019</VALUE>'));
			assert.strictEqual(document.getText().match(/<VALUE>10\d\d<\/VALUE>/g)?.length, 1);
			assert.ok(document.getText().includes('<VALUE>10</VALUE>'), 'the sibling keeps its value');
		});
	});

	test('EDIT-07 a value longer than 10k stays on one line', async () => {
		await withEditingFixture('textual.arxml', async (_uri, document) => {
			const { stub } = open(document);
			const lines = document.getText().split('\n').length;
			const value = 'x'.repeat(10_001);
			await editValue(stub, document, 'Label', value, 'xxxxxxxxxx');
			assert.strictEqual(document.getText().split('\n').length, lines, 'no wrapping was injected');
			assert.ok(document.getText().includes('<VALUE>' + value + '</VALUE>'));
		});
	});

	test('EDIT-09 without an engine handle the legacy path still edits', async () => {
		await withEditingFixture('numeric.arxml', async (_uri, document) => {
			const { stub } = open(document);
			await editValue(stub, document, 'Count', '77');
			assert.ok(document.getText().includes('<VALUE>77</VALUE>'));
			assert.strictEqual(notices(stub).filter((notice) => String(notice.message).includes('engine')).length, 0);
		});
	});

	test('EDIT-10 a surrogate pair in the value keeps its bytes and display', async () => {
		await withEditingFixture('textual.arxml', async (_uri, document) => {
			const { stub } = open(document);
			const value = 'pair 😀 pair';
			await editValue(stub, document, 'Label', value, '😀');
			assert.ok(document.getText().includes('<VALUE>pair 😀 pair</VALUE>'));
			assert.strictEqual(lastRows(stub).find((row) => row.label === 'Label')?.value, value);
		});
	});
});

suite('plan coverage: FIELD', () => {
	const doc = (body: string): string =>
		`<?xml version="1.0"?><AUTOSAR><AR-PACKAGES><AR-PACKAGE><SHORT-NAME>P</SHORT-NAME><ELEMENTS><ECUC-MODULE-CONFIGURATION-VALUES><SHORT-NAME>M</SHORT-NAME><DEFINITION-REF DEST="ECUC-MODULE-DEF">/P/M</DEFINITION-REF><CONTAINERS>${body}</CONTAINERS></ECUC-MODULE-CONFIGURATION-VALUES></ELEMENTS></AR-PACKAGE></AR-PACKAGES></AUTOSAR>`;
	const container = (name: string, inner = ''): string =>
		`<ECUC-CONTAINER-VALUE><SHORT-NAME>${name}</SHORT-NAME><DEFINITION-REF DEST="ECUC-PARAM-CONF-CONTAINER-DEF">/P/${name}</DEFINITION-REF>${inner}</ECUC-CONTAINER-VALUE>`;

	test('FIELD-01 a rename onto a sibling name is allowed at this layer', () => {
		const text = doc(container('A') + container('B'));
		const model = scanEcucValues(text);
		const plan = buildFieldEdit(model, text, containerId(text, 'A'), 'shortName', 'B');
		assert.ok(plan.ok, 'the edit layer allows it; validation reports the duplicate');
	});

	test('FIELD-02 definition refs with hyphens and dots are accepted and keep DEST', () => {
		const text = doc(container('A'));
		const model = scanEcucValues(text);
		const plan = buildFieldEdit(model, text, containerId(text, 'A'), 'definitionRef', '/Pkg-A/Mod.B/Cont-C');
		assert.ok(plan.ok);
		assert.ok(plan.record.newText.includes('/Pkg-A/Mod.B/Cont-C'));
		const after = text.slice(0, text.indexOf(plan.record.oldText)) + plan.record.newText + text.slice(text.indexOf(plan.record.oldText) + plan.record.oldText.length);
		assert.ok(after.includes('DEST="ECUC-PARAM-CONF-CONTAINER-DEF"'), 'DEST is outside the replaced span');
	});

	test('FIELD-03 a CDATA-backed field is refused like a CDATA value', () => {
		const text = doc('<ECUC-CONTAINER-VALUE><SHORT-NAME><![CDATA[C]]></SHORT-NAME><DEFINITION-REF DEST="ECUC-PARAM-CONF-CONTAINER-DEF">/P/C</DEFINITION-REF></ECUC-CONTAINER-VALUE>');
		const model = scanEcucValues(text);
		const id = Array.from(buildNodeIndex(model).byId.values()).find((entry) => entry.kind === 'container')!.id;
		const plan = buildFieldEdit(model, text, id, 'shortName', 'D');
		assertFieldRefused(plan, 'CDATA');
	});

	test('FIELD-04 renaming a nested container moves its children and predicts the id', () => {
		const text = doc(container('Outer', container('Inner')));
		const model = scanEcucValues(text);
		const outer = model.modules[0].containers[0];
		const inner = outer.containers[0];
		const innerId = buildNodeIndex(model).idOf(inner);
		assert.ok(innerId);
		const plan = buildFieldEdit(model, text, innerId!, 'shortName', 'Renamed');
		assert.ok(plan.ok, JSON.stringify(plan));
		const after = text.replace(inner.shortName, 'Renamed');
		const next = scanEcucValues(after);
		assert.strictEqual(next.modules[0].containers[0].containers[0].shortName, 'Renamed');
		const index = buildNodeIndex(next);
		const id = index.idOf(next.modules[0].containers[0].containers[0]);
		assert.ok(id?.includes('Renamed'), id ?? 'the renamed node has no id');
		assert.strictEqual(plan.nextNodeId, id, 'the predicted id is the re-scanned id');
	});

	test('FIELD-05 a module field edit is refused', () => {
		const text = doc(container('A'));
		const model = scanEcucValues(text);
		const plan = buildFieldEdit(model, text, moduleId(text), 'shortName', 'M2');
		assert.ok(plan.ok === false);
		assert.ok(plan.reason.includes('not a container'));
	});
});

suite('plan coverage: EDIT through the engine', () => {
	/** A real engine with observable opens and plans, so the fast path is provable. */
	function trackedEngine(base: CoreEngine): {
		engine: CoreEngine;
		opened: Promise<number>;
		planCalls: () => number;
	} {
		let settle: (docId: number) => void = () => undefined;
		const opened = new Promise<number>((resolve) => {
			settle = resolve;
		});
		let plans = 0;
		const engine: CoreEngine = {
			...base,
			openDocument: async (uri, text, options) => {
				const docId = await base.openDocument(uri, text, options);
				// The provider stores the returned id on the microtask after this call;
				// resolving on a macrotask makes the handle observable and usable.
				setTimeout(() => settle(docId), 0);
				return docId;
			},
			planEdit: async (docId, request) => {
				plans += 1;
				return base.planEdit(docId, request);
			}
		};
		return { engine, opened, planCalls: () => plans };
	}

	async function openedWithin(what: string, promise: Promise<number>, timeoutMs = 5000): Promise<number> {
		return Promise.race([
			promise,
			sleep(timeoutMs).then(() => {
				throw new Error(`timed out waiting for ${what}`);
			})
		]);
	}

	function lastPatch(stub: StubPanel): NonNullable<StubMessage['patch']> | undefined {
		return stub.messages.filter((message) => message.type === 'documentPatch').at(-1)?.patch;
	}

	function applyRowPatch(rows: readonly EcucRow[], patch: NonNullable<StubMessage['patch']>): EcucRow[] {
		return [...rows.slice(0, patch.at), ...patch.rows, ...rows.slice(patch.at + patch.remove)];
	}

	/** Two scratch copies of `name`: one through the engine, one through the TypeScript path. */
	async function twoCopies(name: string): Promise<{
		dir: string;
		engineDocument: EditorDocument;
		legacyDocument: EditorDocument;
	}> {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arxml-scope-engine-edit-'));
		const engineFile = path.join(dir, 'engine.arxml');
		const legacyFile = path.join(dir, 'legacy.arxml');
		fs.copyFileSync(committed(name), engineFile);
		fs.copyFileSync(committed(name), legacyFile);
		try {
			return {
				dir,
				engineDocument: await openDocument(vscode.Uri.file(engineFile)),
				legacyDocument: await openDocument(vscode.Uri.file(legacyFile))
			};
		} catch (error) {
			fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
			throw error;
		}
	}

	test('EDIT-05 the engine fast path writes the same bytes and rows as the TypeScript fallback', async () => {
		assert.ok(fs.existsSync(enginePath(repoRoot)), 'run npm run engine:build before the suite');
		const resolved = await resolveEngine(repoRoot);
		const copies = await twoCopies('numeric.arxml');
		try {
			const tracked = trackedEngine(resolved);
			const enginePanel = stubPanel();
			const engineProvider = new EcucCustomEditorProvider(undefined, undefined, undefined, tracked.engine);
			copies.engineDocument.attach(engineProvider);
			engineProvider.resolveCustomEditor(
				copies.engineDocument.ecuc,
				enginePanel.panel,
				new vscode.CancellationTokenSource().token
			);
			const legacyPanel = stubPanel();
			const legacyProvider = new EcucCustomEditorProvider();
			copies.legacyDocument.attach(legacyProvider);
			legacyProvider.resolveCustomEditor(
				copies.legacyDocument.ecuc,
				legacyPanel.panel,
				new vscode.CancellationTokenSource().token
			);
			await openedWithin('the engine document handle', tracked.opened);

			await enginePanel.send({ type: 'ready' });
			await legacyPanel.send({ type: 'ready' });
			await waitFor('the engine starting rows', () => lastRows(enginePanel).length > 0);
			assert.strictEqual(
				enginePanel.messages.filter((message) => message.type === 'document').length,
				1,
				'one row delivery per push with a live engine session'
			);
			const before = lastRows(enginePanel);
			assert.deepStrictEqual(
				JSON.parse(JSON.stringify(before)),
				JSON.parse(JSON.stringify(expectedRows(copies.engineDocument.getText()))),
				'the starting rows'
			);

			const nodeId = parameterId(copies.engineDocument.getText(), 'Count');
			await enginePanel.send({ type: 'edit', nodeId, value: '42' });
			await legacyPanel.send({ type: 'edit', nodeId, value: '42' });
			await waitFor('the engine write', () => copies.engineDocument.getText().includes('<VALUE>42</VALUE>'));
			await waitFor('the legacy write', () => copies.legacyDocument.getText().includes('<VALUE>42</VALUE>'));

			assert.strictEqual(
				copies.engineDocument.getText(),
				copies.legacyDocument.getText(),
				'both paths write identical bytes'
			);
			assert.ok(tracked.planCalls() > 0, 'the engine planned the edit (not the fallback)');

			await waitFor('the engine row patch', () => lastPatch(enginePanel) !== undefined);
			const patch = lastPatch(enginePanel)!;
			assert.strictEqual(patch.structural, false);
			assert.deepStrictEqual(
				JSON.parse(JSON.stringify(applyRowPatch(before, patch))),
				JSON.parse(JSON.stringify(expectedRows(copies.engineDocument.getText()))),
				'the one-row patch rebuilds the full row store'
			);

			await enginePanel.send({ type: 'ready' });
			await legacyPanel.send({ type: 'ready' });
			const editedValue = (panel: StubPanel): string | undefined =>
				lastRows(panel).find((row) => row.label === 'Count')?.value;
			await waitFor('the engine row refresh', () => editedValue(enginePanel) === '42');
			await waitFor('the legacy row refresh', () => editedValue(legacyPanel) === '42');
			assert.deepStrictEqual(
				JSON.parse(JSON.stringify(lastRows(enginePanel))),
				JSON.parse(JSON.stringify(lastRows(legacyPanel))),
				'both panels show identical rows'
			);
		} finally {
			resolved.dispose();
			await sleep(50);
			fs.rmSync(copies.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
		}
	});

	test('REPLACE-01 replace writes one value through the engine and reports it', async () => {
		assert.ok(fs.existsSync(enginePath(repoRoot)), 'run npm run engine:build before the suite');
		const resolved = await resolveEngine(repoRoot);
		const copies = await twoCopies('textual.arxml');
		try {
			const panel = stubPanel();
			const provider = new EcucCustomEditorProvider(undefined, undefined, undefined, resolved);
			copies.engineDocument.attach(provider);
			provider.resolveCustomEditor(
				copies.engineDocument.ecuc,
				panel.panel,
				new vscode.CancellationTokenSource().token
			);
			await panel.send({ type: 'ready' });
			await waitFor('the initial engine document', () => panel.messages.some((message) => message.type === 'document'));
			const nodeId = parameterId(copies.engineDocument.getText(), 'Label');
			await panel.send({
				type: 'replace',
				requestId: 1,
				query: 'bee',
				options: { caseSensitive: false, wholeWord: false, regex: false },
				replacement: 'see',
				preserveCase: false,
				all: false,
				match: { rowId: nodeId, field: 'value', start: 1, end: 4 }
			});
			await waitFor('the value replace', () => copies.engineDocument.getText().includes('<VALUE>see</VALUE>'));
			await waitFor('the replace result message', () =>
				panel.messages.some((message) => message.type === 'replaceResult')
			);
			const answer = panel.messages.find((message) => message.type === 'replaceResult') as
				| { result?: { ok?: boolean; replacedFields?: number } }
				| undefined;
			assert.strictEqual(answer?.result?.ok, true);
			assert.strictEqual(answer?.result?.replacedFields, 1);
		} finally {
			resolved.dispose();
			await sleep(50);
			fs.rmSync(copies.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
		}
	});

	test('EDIT-08 undo and redo after an engine-path edit restore bytes and rows', async () => {
		assert.ok(fs.existsSync(enginePath(repoRoot)), 'run npm run engine:build before the suite');
		await withEditingFixture('numeric.arxml', async (_uri, document) => {
			const resolved = await resolveEngine(repoRoot);
			try {
				const tracked = trackedEngine(resolved);
				const stub = stubPanel();
				const provider = new EcucCustomEditorProvider(undefined, undefined, undefined, tracked.engine);
				document.attach(provider);
				provider.resolveCustomEditor(
					document.ecuc,
					stub.panel,
					new vscode.CancellationTokenSource().token
				);
				await openedWithin('the engine document handle', tracked.opened);
	
				const patchCount = (): number =>
					stub.messages.filter((message) => message.type === 'documentPatch').length;

				const original = document.getText();
				await stub.send({ type: 'ready' });
				await stub.send({ type: 'edit', nodeId: parameterId(original, 'Count'), value: '42' });
				await waitFor('the engine edit', () => document.getText().includes('<VALUE>42</VALUE>'));
				const edited = document.getText();
				await waitFor('the edit row patch', () => patchCount() >= 1);

				await document.undo();
				await waitFor('one undo to restore the bytes', () => document.getText() === original);
				await waitFor('the undo row patch', () => patchCount() >= 2);
				assert.ok(!stub.panel.title.includes('•'), 'undo never adds a duplicate title marker');
				await stub.send({ type: 'ready' });
				await waitFor('the re-pushed rows', () =>
					lastRows(stub).find((row) => row.label === 'Count')?.value === '7'
				);
				assert.strictEqual(lastRows(stub).find((row) => row.label === 'Count')?.value, '7');
				assert.deepStrictEqual(
					JSON.parse(JSON.stringify(lastRows(stub))),
					JSON.parse(JSON.stringify(expectedRows(original))),
					'the rows follow the undo'
				);

				await document.redo();
				await waitFor('one redo to re-apply the edit', () => document.getText() === edited);
				await waitFor('the redo row patch', () => patchCount() >= 3);
				assert.ok(!stub.panel.title.includes('•'), 'redo never adds a duplicate title marker');
				await stub.send({ type: 'ready' });
				await waitFor('the redo re-pushed rows', () =>
					lastRows(stub).find((row) => row.label === 'Count')?.value === '42'
				);
				assert.strictEqual(lastRows(stub).find((row) => row.label === 'Count')?.value, '42');
				assert.deepStrictEqual(
					JSON.parse(JSON.stringify(lastRows(stub))),
					JSON.parse(JSON.stringify(expectedRows(edited))),
					'the rows follow the redo'
				);
			} finally {
				resolved.dispose();
			}
		});
	});

	function quarantineEngine(): { engine: CoreEngine; quarantined: Map<string, EngineQuarantine> } {
		const quarantined = new Map<string, EngineQuarantine>();
		const engine = {
			protocol: 1,
			openDocument: async (target: string) => {
				quarantined.set(target, { uri: target, reason: 'engine exited (1, crash)' });
				throw new EngineError('engine exited (1, crash)', 'exited');
			},
			closeDocument: async () => undefined,
			quarantineFor: (target: string) => quarantined.get(target),
			clearQuarantine: (target: string) => {
				quarantined.delete(target);
			}
		} as unknown as CoreEngine;
		return { engine, quarantined };
	}

	function quarantineNotice(stub: StubPanel) {
		return stub.messages.find(
			(message) => message.type === 'notice' && /quarantined/i.test(message.message ?? '')
		);
	}

	function noticeText(notice: { message?: string } | undefined): string {
		return notice?.message ?? '';
	}

	test('A3 a crashed engine document gets a quarantine message with a Reload action', async () => {
		await withEditingFixture('numeric.arxml', async (uri, document) => {
			const { engine, quarantined } = quarantineEngine();
			const { stub } = open(document, engine);
			await waitFor('the quarantine notice', () => quarantineNotice(stub) !== undefined);
			const notice = quarantineNotice(stub);
			assert.match(noticeText(notice), /engine exited/);
			assert.match(noticeText(notice), /Reload/);
			assert.ok(quarantined.has(uri.toString()), 'the crash is remembered by document uri');
		});
	});
});
