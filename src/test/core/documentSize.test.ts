import * as assert from 'assert';

import {
	DEFAULT_DIFF_LARGE_FILE_LIMIT_MB,
	DEFAULT_LARGE_FILE_LIMIT_MB,
	HARD_LARGE_FILE_LIMIT_MB,
	decisionFor,
	diffDecisionFor,
	formatMiB,
	hardLimitMB,
	editorLimitMB,
	normalizedLimitMB,
} from '../../core/ecuc/documentSize';

const MiB = 1024 * 1024;

suite('ECUC open-size policy', () => {
	test('the soft boundary is inclusive and never refuses', () => {
		const atLimit = decisionFor(DEFAULT_LARGE_FILE_LIMIT_MB * MiB);
		assert.strictEqual(atLimit.warning, 'large');
		assert.strictEqual(atLimit.limitMB, DEFAULT_LARGE_FILE_LIMIT_MB);
		assert.match(atLimit.message, /20 MiB/);

		const over = decisionFor(DEFAULT_LARGE_FILE_LIMIT_MB * MiB + 1);
		assert.strictEqual(over.warning, 'large');
		assert.strictEqual(over.limitBytes, DEFAULT_LARGE_FILE_LIMIT_MB * MiB);
		assert.match(over.message, /20 MiB/);
		assert.match(over.message, /Open|open/);
		assert.doesNotMatch(over.message, /cannot|refus|not supported/i);
	});

	test('the hard warning starts at twice the soft limit with a 50 MiB floor', () => {
		assert.strictEqual(decisionFor(HARD_LARGE_FILE_LIMIT_MB * MiB - 1).warning, 'large');
		const hard = decisionFor(HARD_LARGE_FILE_LIMIT_MB * MiB);
		assert.strictEqual(hard.warning, 'hard');
		assert.strictEqual(hard.limitMB, HARD_LARGE_FILE_LIMIT_MB);
		assert.match(hard.message, /50 MiB/);
	});

	test('the soft limit is not clamped and the hard tier scales with it', () => {
		assert.strictEqual(hardLimitMB(150), 300);
		assert.strictEqual(editorLimitMB(150), 150);
		assert.strictEqual(decisionFor(150 * MiB, { limitMB: 150 }).warning, 'large');
		const hard = decisionFor(300 * MiB, { limitMB: 150 });
		assert.strictEqual(hard.warning, 'hard');
		assert.strictEqual(hard.limitMB, 300);
	});

	test('a low soft limit still keeps the standard hard tier', () => {
		assert.strictEqual(hardLimitMB(10), HARD_LARGE_FILE_LIMIT_MB);
		assert.strictEqual(decisionFor(10 * MiB, { limitMB: 10 }).warning, 'large');
		assert.strictEqual(decisionFor(50 * MiB, { limitMB: 10 }).warning, 'hard');
	});

	test('an absent or invalid limit falls back to the default', () => {
		assert.strictEqual(normalizedLimitMB(undefined), DEFAULT_LARGE_FILE_LIMIT_MB);
		assert.strictEqual(normalizedLimitMB(0), DEFAULT_LARGE_FILE_LIMIT_MB);
		assert.strictEqual(normalizedLimitMB(-5), DEFAULT_LARGE_FILE_LIMIT_MB);
		assert.strictEqual(normalizedLimitMB(Number.NaN), DEFAULT_LARGE_FILE_LIMIT_MB);
		assert.strictEqual(normalizedLimitMB(42), 42);
	});

	test('sizes are reported in MiB with one decimal', () => {
		assert.strictEqual(formatMiB(0), '0.0');
		assert.strictEqual(formatMiB(1.5 * MiB), '1.5');
		assert.strictEqual(decisionFor(123.4 * MiB).sizeMiB, '123.4');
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
