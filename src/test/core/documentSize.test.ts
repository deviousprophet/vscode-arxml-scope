import * as assert from 'assert';

import {
	DEFAULT_DIFF_LARGE_FILE_LIMIT_MB,
	diffDecisionFor,
	formatMiB,
} from '../../core/ecuc/documentSize';

const MiB = 1024 * 1024;

suite('diff size warning', () => {
	test('sizes are reported in MiB with one decimal', () => {
		assert.strictEqual(formatMiB(0), '0.0');
		assert.strictEqual(formatMiB(1.5 * MiB), '1.5');
	});

	test('the diff decision measures each side against its own limit', () => {
		const under = diffDecisionFor(10 * MiB, 20 * MiB);
		assert.strictEqual(under.warning, false);
		assert.strictEqual(under.side, undefined);
		assert.strictEqual(under.limitMB, DEFAULT_DIFF_LARGE_FILE_LIMIT_MB);

		const right = diffDecisionFor(10 * MiB, 51 * MiB);
		assert.strictEqual(right.warning, true);
		assert.strictEqual(right.side, 'right');
		assert.match(right.message, /right file/);
		assert.match(right.message, /50 MiB/);

		const left = diffDecisionFor(60 * MiB, 10 * MiB);
		assert.strictEqual(left.side, 'left');

		const both = diffDecisionFor(60 * MiB, 70 * MiB);
		assert.strictEqual(both.side, 'right');
		assert.strictEqual(both.bytes, 70 * MiB);
	});

	test('the diff boundary is exclusive', () => {
		assert.strictEqual(diffDecisionFor(50 * MiB, 50 * MiB).warning, false);
		assert.strictEqual(diffDecisionFor(50 * MiB + 1, 0).warning, true);
	});
});
