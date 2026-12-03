import * as assert from 'assert';
import { readFileSync } from 'fs';
import { join } from 'path';

/**
 * VS Code supplies one API instance per webview. The session wrappers reset the
 * cached API for tests, so the page must reset first and only then acquire it.
 * Posting `bootStarted` at module scope acquires before the reset and makes the
 * later `ready` post throw, leaving the editor empty.
 */
suite('editor boot API order', () => {
	test('bootStarted is posted after the API reset', () => {
		const source = readFileSync(join(__dirname, '../../../src/webview/editorMonaco.ts'), 'utf8');
		const reset = source.indexOf('resetVsCodeApi();');
		const boot = source.indexOf("postToHost({ type: 'bootStarted' })");
		assert.ok(reset >= 0, 'mountEditor resets the API');
		assert.ok(boot >= 0, 'the page still reports bootStarted');
		assert.ok(reset < boot, 'resetVsCodeApi must run before the first post');
		assert.strictEqual(
			source.indexOf("postToHost({ type: 'bootStarted' })", boot + 1),
			-1,
			'bootStarted is posted once, inside mountEditor'
		);
	});
});
