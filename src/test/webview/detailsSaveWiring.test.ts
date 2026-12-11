/**
 * Where the save gesture is wired, and where the Details panel is mounted.
 *
 * `editorMonaco.ts` cannot be booted under jsdom without Monaco, its models and
 * its workers, so the invariants that live at page scope are read from the
 * source the way `bootOrder.test.ts` reads the boot order. These assertions are
 * deliberately narrow: one binding, one call, one mount site.
 */
import * as assert from 'assert';
import { readFileSync } from 'fs';
import { join } from 'path';

function source(relative: string): string {
	return readFileSync(join(__dirname, '../../../src/webview', relative), 'utf8');
}

/** The body of a top-level function, up to the next top-level declaration. */
function functionBody(text: string, name: string): string {
	const start = text.indexOf('function ' + name);
	assert.ok(start >= 0, name + ' still exists');
	const next = text.slice(start + 1).search(/\n(function |const |export )/);
	const end = next < 0 ? text.length : start + 1 + next;
	return text.slice(start, end);
}

suite('Details save gesture wiring', () => {
	test('the page binds Ctrl+S on document in the capture phase', () => {
		const text = source('editorMonaco.ts');
		const binding = "document.addEventListener('keydown', handleSaveShortcut, true);";
		const occurrences = text.split(binding).length - 1;
		assert.strictEqual(occurrences, 1, 'exactly one document-capture keydown binding, with the capture flag');
	});

	test('the handler claims the chord and reaches the save', () => {
		const text = source('editorMonaco.ts');
		const body = functionBody(text, 'handleSaveShortcut');
		assert.ok(/isSaveShortcut\(event\)/.test(body), 'the handler still gates on the shortcut predicate');
		assert.ok(/event\.preventDefault\(\)/.test(body), 'the handler claims the chord');
		assert.ok(/requestSave\(\)/.test(body), 'the handler reaches the save');
	});

	test('the save has no focus guard, so it is reachable from the panel', () => {
		const text = source('editorMonaco.ts');
		const body = functionBody(text, 'requestSave');
		assert.ok(!/hasTextFocus/.test(body), 'a focused editor is not required');
		assert.ok(!/activeElement/.test(body), 'the active element is not consulted');
	});

	test('the Details editor is mounted by the editor page only', () => {
		assert.ok(/setDetailsEditorHost\(\{/.test(source('editorMonaco.ts')), 'the editor page mounts it');
		const diff = source('diffMonaco.ts');
		assert.ok(!/detailsEditor/.test(diff), 'the diff page has no Details panel');
		assert.ok(!/setDetailsEditorHost/.test(diff), 'and therefore no host to bind');
	});
});
