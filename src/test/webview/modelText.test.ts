/**
 * The write path that keeps Monaco folds alive across a document rebuild.
 *
 * `setValue` replaces the whole model and discards every fold region (and the cursor).
 * These tests pin the narrower splice: only the rows that actually changed are replaced,
 * so a collapsed module/container survives a save.
 */
import * as assert from 'assert';
import { applyLineEdit, type LineEdit } from '../../core/diff/minimalEdit';
import { patchModelText, type ModelTextTarget } from '../../webview/monaco/modelText';

const DOCUMENT = [
	'module Gen.LoadMod_0 "LoadMod_0" (VariantPreCompile)',
	'{',
	'    /* Container_0. */',
	'    Container_0 "Container_0"',
	'    {',
	'        Parameter_A = 1',
	'    }',
	'}',
	''
].join('\n');

class RecordingModel implements ModelTextTarget {
	edits: LineEdit[] = [];

	constructor(public text: string) {}

	getValue(): string {
		return this.text;
	}

	replaceLines(edit: LineEdit): void {
		this.edits.push(edit);
		this.text = applyLineEdit(this.text, edit);
	}
}

suite('model text write path', () => {
	test('an unchanged document needs no edit', () => {
		const model = new RecordingModel(DOCUMENT);
		assert.strictEqual(patchModelText(model, DOCUMENT), false);
		assert.deepStrictEqual(model.edits, []);
	});

	test('a short-name save replaces only the edited row', () => {
		const model = new RecordingModel(DOCUMENT);
		const next = DOCUMENT.replace(
			'    Container_0 "Container_0"',
			'    Container_0 "Container_0123"'
		);
		assert.strictEqual(patchModelText(model, next), true);
		assert.deepStrictEqual(model.edits, [
			{ startLine: 4, deleteCount: 1, text: '    Container_0 "Container_0123"\n' }
		]);
		assert.strictEqual(model.text, next);
	});

	test('an inserted row does not replace the surrounding module', () => {
		const model = new RecordingModel(DOCUMENT);
		const next = DOCUMENT.replace(
			'        Parameter_A = 1',
			'        Parameter_A = 1\n        Parameter_B = 2'
		);
		assert.strictEqual(patchModelText(model, next), true);
		assert.strictEqual(model.edits.length, 1);
		assert.deepStrictEqual(model.edits[0], {
			startLine: 7,
			deleteCount: 0,
			text: '        Parameter_B = 2\n'
		});
		assert.strictEqual(model.text, next);
	});

	test('a changed block never replaces the whole document', () => {
		const model = new RecordingModel(DOCUMENT);
		const next = DOCUMENT.replace(
			'    {\n        Parameter_A = 1\n    }',
			'    {\n        Parameter_A = 2\n        Parameter_B = 3\n    }'
		);
		assert.strictEqual(patchModelText(model, next), true);
		assert.strictEqual(model.edits.length, 1);
		assert.ok(model.edits[0].deleteCount < DOCUMENT.split('\n').length - 1);
		assert.strictEqual(model.text, next);
	});
});
