import * as assert from 'assert';
import { shouldUseLocalRedo, shouldUseLocalUndo } from '../../webview/monaco/draftUndo';

suite('invalid draft undo gate', () => {
	test('a valid pending draft uses the local undo stack', () => {
		assert.strictEqual(shouldUseLocalUndo(1, 0), true);
	});

	test('an invalid draft uses the local undo stack', () => {
		assert.strictEqual(shouldUseLocalUndo(0, 1), true);
		assert.strictEqual(shouldUseLocalUndo(1, 1), true);
	});

	test('no local draft leaves undo to the document history', () => {
		assert.strictEqual(shouldUseLocalUndo(0, 0), false);
	});

	test('invalid text keeps redo local, and an active local undo does too', () => {
		assert.strictEqual(shouldUseLocalRedo(1, false), true);
		assert.strictEqual(shouldUseLocalRedo(0, true), true);
		assert.strictEqual(shouldUseLocalRedo(0, false), false);
	});
});
