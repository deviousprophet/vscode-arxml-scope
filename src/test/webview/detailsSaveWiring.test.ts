/**
 * Source contract for where the save gesture is wired, and where the Details
 * panel is mounted.
 *
 * `editorMonaco.ts` cannot be booted under jsdom without Monaco, its models and
 * its workers, so these invariants are read from the source. `testing.md` asks
 * source-level wiring tests to say so in their names, which is why every suite
 * and test below is labelled "source contract". The behavioural half of the
 * claim lives in `detailsSaveGesture.test.ts`.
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

suite('Details save gesture wiring (source contract)', () => {
	test('source contract: the page binds Ctrl+S on document in the capture phase', () => {
		// Whitespace-tolerant so a Prettier rewrap is not a failure; the capture
		// flag has to stay on the same call.
		const binding = /addEventListener\(\s*'keydown'\s*,\s*handleSaveShortcut\s*,\s*true\s*\)/g;
		const matches = source('editorMonaco.ts').match(binding) ?? [];
		assert.strictEqual(matches.length, 1, 'exactly one document-capture keydown binding, with the capture flag');
	});

	test('source contract: the handler claims the chord and reaches the save', () => {
		const body = functionBody(source('editorMonaco.ts'), 'handleSaveShortcut');
		assert.ok(/isSaveShortcut\(event\)/.test(body), 'the handler still gates on the shortcut predicate');
		assert.ok(/event\.preventDefault\(\)/.test(body), 'the handler claims the chord so the panel never sees it');
		assert.ok(/requestSave\(\)/.test(body), 'the handler reaches the save');
	});

	test('source contract: the save consults no focus state, so the panel reaches it', () => {
		const body = functionBody(source('editorMonaco.ts'), 'requestSave');
		assert.ok(!/hasTextFocus/.test(body), 'a focused editor is not required');
		assert.ok(!/activeElement/.test(body), 'the active element is not consulted');
	});

	test('source contract: the Details editor is mounted by the editor page only', () => {
		assert.ok(/setDetailsEditorHost\(\{/.test(source('editorMonaco.ts')), 'the editor page mounts it');
		const diff = source('diffMonaco.ts');
		assert.ok(!/detailsEditor/.test(diff), 'the diff page has no Details panel');
		assert.ok(!/setDetailsEditorHost/.test(diff), 'and therefore no host to bind');
	});
});
