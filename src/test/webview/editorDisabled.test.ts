import * as assert from 'assert';
import { readFileSync } from 'fs';
import { join } from 'path';

/**
 * A whole-line `className` decoration renders on Monaco's empty `.cdr` overlay,
 * so styling that class dims nothing. The disabled class must be inline on the
 * text spans; this pins the mechanism that made the screenshot's row stay bright.
 */
suite('condition-disabled rendering', () => {
	test('the disabled class is applied inline and has a visible style', () => {
		const source = readFileSync(join(__dirname, '../../../src/webview/editorMonaco.ts'), 'utf8');
		assert.ok(source.includes("inlineClassName: 'arxml-disabled'"), 'the disabled class lands on the line text');
		const css = readFileSync(join(__dirname, '../../../src/webview/monaco/monaco.css'), 'utf8');
		assert.ok(css.includes('.monaco-editor .arxml-disabled'), 'the disabled class is styled');
	});
});
