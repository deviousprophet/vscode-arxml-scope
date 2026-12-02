import * as assert from 'assert';
import {
	selectionInsideField,
	type SyntheticLine
} from '../../webview/monaco/synthetic';

const TEXT = '    Container_0 "Container_0"';
const VALUE_START = TEXT.indexOf('"Container_0"') + 2;
const VALUE_LENGTH = 'Container_0'.length;

const LINE: SyntheticLine = {
	line: 4,
	rowId: 'container',
	kind: 'container',
	text: TEXT,
	fieldSpans: [
		{
			field: 'shortName',
			nodeId: 'container',
			startColumn: VALUE_START,
			endColumn: VALUE_START + VALUE_LENGTH,
			text: 'Container_0'
		}
	],
	searchSpans: []
};

function caret(column: number): { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number } {
	return {
		startLineNumber: 4,
		startColumn: column,
		endLineNumber: 4,
		endColumn: column
	};
}

suite('selection editability', () => {
	test('a caret inside the short name is editable', () => {
		assert.strictEqual(selectionInsideField(LINE, caret(VALUE_START)), true);
		assert.strictEqual(selectionInsideField(LINE, caret(VALUE_START + 3)), true);
	});

	test('a caret just after the last editable character is editable', () => {
		assert.strictEqual(selectionInsideField(LINE, caret(VALUE_START + VALUE_LENGTH)), true);
	});

	test('the closing quote and surrounding syntax are not editable', () => {
		assert.strictEqual(selectionInsideField(LINE, caret(VALUE_START - 1)), false);
		assert.strictEqual(selectionInsideField(LINE, caret(VALUE_START + VALUE_LENGTH + 1)), false);
		assert.strictEqual(selectionInsideField(LINE, caret(1)), false);
	});

	test('a selection must stay inside one span', () => {
		const inside = {
			startLineNumber: 4,
			startColumn: VALUE_START,
			endLineNumber: 4,
			endColumn: VALUE_START + VALUE_LENGTH
		};
		assert.strictEqual(selectionInsideField(LINE, inside), true);
		assert.strictEqual(
			selectionInsideField(LINE, { ...inside, endColumn: inside.endColumn + 1 }),
			false
		);
		assert.strictEqual(
			selectionInsideField(LINE, { ...inside, startColumn: inside.startColumn - 1 }),
			false
		);
		assert.strictEqual(
			selectionInsideField(LINE, { ...inside, endLineNumber: 5 }),
			false
		);
	});

	test('an empty value is editable at its single column', () => {
		const empty: SyntheticLine = {
			...LINE,
			text: '    Value = ""',
			fieldSpans: [
				{
					field: 'value',
					nodeId: 'parameter',
					startColumn: 14,
					endColumn: 14,
					text: ''
				}
			]
		};
		assert.strictEqual(selectionInsideField(empty, { ...caret(14), startLineNumber: 4, endLineNumber: 4 }), true);
	});

	test('a missing line is never editable', () => {
		assert.strictEqual(selectionInsideField(undefined, caret(VALUE_START)), false);
	});
});
