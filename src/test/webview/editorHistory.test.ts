import * as assert from 'assert';
import {
	createEditorHistory,
	historyRowId,
	type EditorHistoryEntry
} from '../../webview/editorHistory';

function entry(after: string, before: string, nodeId = 'node'): EditorHistoryEntry {
	return { nodeId, field: 'value', before, after };
}

suite('editor history', () => {
	test('undo moves back one document edit at a time', () => {
		const history = createEditorHistory();
		history.push(entry('2', '1'));
		history.push(entry('3', '2'));
		assert.strictEqual(history.cursor, 2);
		assert.deepStrictEqual(history.undo()?.after, '3');
		assert.strictEqual(history.cursor, 1);
		assert.deepStrictEqual(history.undo()?.after, '2');
		assert.strictEqual(history.undo(), undefined);
	});

	test('redo moves forward and stops at the tip', () => {
		const history = createEditorHistory();
		history.push(entry('2', '1'));
		history.push(entry('3', '2'));
		history.undo();
		history.undo();
		assert.deepStrictEqual(history.redo()?.after, '2');
		assert.deepStrictEqual(history.redo()?.after, '3');
		assert.strictEqual(history.redo(), undefined);
	});

	test('a new edit after undo truncates the redo tail', () => {
		const history = createEditorHistory();
		history.push(entry('2', '1'));
		history.push(entry('3', '2'));
		history.undo();
		history.push(entry('4', '2'));
		assert.deepStrictEqual(
			history.entries.map((item) => item.after),
			['2', '4']
		);
		assert.strictEqual(history.cursor, 2);
		assert.strictEqual(history.redo(), undefined);
	});

	test('clear resets the journal', () => {
		const history = createEditorHistory();
		history.push(entry('2', '1'));
		history.clear();
		assert.strictEqual(history.cursor, 0);
		assert.deepStrictEqual(history.entries, []);
		assert.strictEqual(history.undo(), undefined);
	});

	test('undo and redo resolve the id across a rename', () => {
		const resolved = new Map([
			['old', 'new'],
			['new', 'new']
		]);
		const resolve = (id: string): string | undefined => resolved.get(id);
		const renamed: EditorHistoryEntry = {
			nodeId: 'old',
			nextNodeId: 'new',
			field: 'shortName',
			before: 'Old',
			after: 'New'
		};
		assert.strictEqual(historyRowId(renamed, 'undo', resolve), 'new');
		assert.strictEqual(historyRowId(renamed, 'redo', resolve), 'new');
		assert.strictEqual(historyRowId({ ...renamed, nextNodeId: undefined }, 'redo', resolve), 'new');
		assert.strictEqual(historyRowId({ ...renamed, nodeId: 'missing', nextNodeId: undefined }, 'undo', resolve), undefined);
	});
});
