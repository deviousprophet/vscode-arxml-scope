/**
 * The host ↔ webview protocol seam. The page and the provider exchange only
 * these typed messages; these tests pin the message discriminators and the
 * shared payload helpers.
 */
import * as assert from 'assert';

import { scanEcucValues } from '../../core/ecuc/scanner';
import { buildRows } from '../../core/ecuc/renderRows';
import { documentHeader, editorMessageType, isEditorProviderMessage } from '../../webviewProtocol';
import type { EditorProviderToWebview, EditorWebviewToProvider } from '../../webviewProtocol';
import {
	diffMessageType,
	isDiffProviderMessage,
	isDiffSide,
	isDiffWebviewMessage
} from '../../diffProtocol';
import type { DiffProviderToWebview, DiffWebviewToProvider } from '../../diffProtocol';
import { fixtureText } from '../core/modelTestUtils';

suite('webview protocol', () => {
	test('the editor host messages have one discriminator and a shape guard', () => {
		const messages: EditorProviderToWebview[] = [
			{ type: 'document', document: { revision: 1, dirty: true } },
			{ type: 'documentRows', revision: 1, seq: 0, last: true, rows: [] },
			{ type: 'parseProgress', revision: 1, phase: 'rows', rowsDone: 2000, rowsTotal: 4000 },
			{ type: 'parseProgress', revision: 1, phase: 'ready', rowsDone: 4000 },
			{
				type: 'documentPatch',
				patch: { at: 0, remove: 0, rows: [], structural: false },
				revision: 2,
				dirty: true,
			},
			{ type: 'editResult', editId: 1, ok: true, revision: 3 },
			{ type: 'editResult', editId: 2, ok: false, reason: 'not an integer', revision: 3 },
			{ type: 'dirty', dirty: false, revision: 4 },
			{ type: 'copyDirty', rows: ['Mod/Items/P.A'] },
			{ type: 'flushEdits', requestId: 1 },
			{ type: 'conditions', entries: [] },
			{ type: 'select', nodeId: 'x' },
			{ type: 'notice', message: 'warning', kind: 'warn', inline: true, scope: 'details' },
			{ type: 'error', message: 'fatal' },
		];
		for (const message of messages) {
			assert.strictEqual(editorMessageType(message), message.type);
			assert.strictEqual(isEditorProviderMessage(message), true);
		}
		assert.strictEqual(isEditorProviderMessage({ type: 'intent' }), false);
		assert.strictEqual(editorMessageType(null), undefined);
	});

	test('the editor webview intents stay a closed union', () => {
		const intents: EditorWebviewToProvider[] = [
			{ type: 'bootStarted' },
			{ type: 'ready' },
			{ type: 'select', nodeId: 'x' },
			{ type: 'reveal', nodeId: 'x' },
			{ type: 'follow', nodeId: 'x' },
			{ type: 'edit', editId: 1, nodeId: 'x', field: 'shortName', value: 'Y', baseRevision: 0 },
			{ type: 'flushed', requestId: 1 },
			{ type: 'delete', nodeId: 'x' },
			{ type: 'duplicate', nodeId: 'x' },
			{ type: 'conditions', entries: [{ name: 'A_SC', value: '1' }] },
		];
		assert.deepStrictEqual(
			intents.map((intent) => intent.type),
			['bootStarted', 'ready', 'select', 'reveal', 'follow', 'edit', 'flushed', 'delete', 'duplicate', 'conditions']
		);
	});

	test('the diff host messages and intents have their own seam', () => {
		const host: DiffProviderToWebview[] = [
			{
				type: 'document',
				semantic: true,
				document: {
					left: { name: 'a', path: '/a' },
					right: { name: 'b', path: '/b' },
					labels: ['a', 'b'],
					leftHeader: { packages: [] },
					rightHeader: { packages: [] },
					rows: [],
					summary: { changed: 0, added: 0, removed: 0, unchanged: 0, renamed: 0 },
					semanticSkipped: 0,
				},
			},
			{ type: 'error', message: 'refresh failed' },
			{ type: 'matchModeState', semantic: true },
			{ type: 'semanticSkip', count: 2, reason: 'budget' },
			{ type: 'semanticSkip', count: 0 },
			{ type: 'labels', labels: ['a •', 'b'] },
			{
				type: 'documentPatch',
				patch: {
					at: 0,
					remove: 0,
					rows: [],
					ancestors: [],
					summary: { changed: 0, added: 0, removed: 0, unchanged: 0, renamed: 0 },
					semanticSkipped: 0,
				},
			},
			{ type: 'copyDirty', rows: { left: [], right: ['Mod/Items/P.A'] } },
			{ type: 'copyResult', ok: true, side: 'left', key: 'Mod/Items/P.A', requestId: 1 },
		];
		for (const message of host) {
			assert.strictEqual(diffMessageType(message), message.type);
			assert.strictEqual(isDiffProviderMessage(message), true);
		}
		assert.strictEqual(isDiffProviderMessage({ type: 'select' }), false);
		const intents: DiffWebviewToProvider[] = [
			{ type: 'ready' },
			{ type: 'matchMode', semantic: false },
			{ type: 'reveal', side: 'right', key: 'row-1' },
			{ type: 'painted', requestId: 1 },
			{ type: 'save', side: 'left' },
			{ type: 'save', side: 'right' },
		];
		assert.deepStrictEqual(intents.map((intent) => intent.type), [
			'ready',
			'matchMode',
			'reveal',
			'painted',
			'save',
			'save'
		]);
		for (const intent of intents) {
			assert.strictEqual(isDiffWebviewMessage(intent), true);
		}
	});
	test('a save intent must name one side; a malformed one is dropped', () => {
		assert.strictEqual(isDiffSide('left'), true);
		assert.strictEqual(isDiffSide('right'), true);
		assert.strictEqual(isDiffSide('both'), false);
		assert.strictEqual(isDiffSide(undefined), false);
		assert.strictEqual(isDiffWebviewMessage({ type: 'save', side: 'right' }), true);
		assert.strictEqual(isDiffWebviewMessage({ type: 'save', side: 'both' }), false);
		assert.strictEqual(isDiffWebviewMessage({ type: 'save' }), false);
		assert.strictEqual(isDiffWebviewMessage({ type: 'not-a-diff-intent' }), false);
		assert.strictEqual(isDiffWebviewMessage(null), false);
	});

	test('the document header comes from the model, not from page markup', () => {
		const model = scanEcucValues(fixtureText('editor/render.arxml'));
		const header = documentHeader(model);
		assert.strictEqual(header.schema, '00048');
		assert.deepStrictEqual(header.packages, ['PkgA.PkgB']);
		const rows = buildRows(model, { sort: 'all', sortExcept: [] }).rows;
		const payload = { header };
		assert.ok(rows.length > 0);
		assert.ok(!JSON.stringify({ payload, rows }).includes('<script'), 'the payload is data');
	});
});
