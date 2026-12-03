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
	test('the soft boundary is exclusive and never refuses', () => {
		const atLimit = decisionFor(DEFAULT_LARGE_FILE_LIMIT_MB * MiB);
		assert.strictEqual(atLimit.warning, 'none');
		assert.strictEqual(atLimit.message, '');
		assert.strictEqual(atLimit.limitMB, DEFAULT_LARGE_FILE_LIMIT_MB);

		const over = decisionFor(DEFAULT_LARGE_FILE_LIMIT_MB * MiB + 1);
		assert.strictEqual(over.warning, 'large');
		assert.strictEqual(over.limitBytes, DEFAULT_LARGE_FILE_LIMIT_MB * MiB);
		assert.match(over.message, /20 MiB/);
		assert.match(over.message, /Open|open/);
		assert.doesNotMatch(over.message, /cannot|refus|not supported/i);
	});

	test('the hard warning starts above the platform ceiling', () => {
		assert.strictEqual(decisionFor(HARD_LARGE_FILE_LIMIT_MB * MiB).warning, 'large');
		const hard = decisionFor(HARD_LARGE_FILE_LIMIT_MB * MiB + 1);
		assert.strictEqual(hard.warning, 'hard');
		assert.strictEqual(hard.limitMB, HARD_LARGE_FILE_LIMIT_MB);
		assert.match(hard.message, /50 MiB/);
	});

	test('the soft limit is clamped to the platform ceiling', () => {
		assert.strictEqual(hardLimitMB(150), HARD_LARGE_FILE_LIMIT_MB);
		assert.strictEqual(editorLimitMB(150), HARD_LARGE_FILE_LIMIT_MB);
		const hard = decisionFor(250 * MiB, { limitMB: 150 });
		assert.strictEqual(hard.warning, 'hard');
		assert.strictEqual(hard.limitMB, HARD_LARGE_FILE_LIMIT_MB);
	});

	test('a low soft limit still keeps the standard hard tier', () => {
		assert.strictEqual(hardLimitMB(10), HARD_LARGE_FILE_LIMIT_MB);
		assert.strictEqual(decisionFor(11 * MiB, { limitMB: 10 }).warning, 'large');
		assert.strictEqual(decisionFor(51 * MiB, { limitMB: 10 }).warning, 'hard');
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

	test('the diff boundary is exclusive and its limit is overridable', () => {
		assert.strictEqual(diffDecisionFor(50 * MiB, 50 * MiB).warning, false);
		assert.strictEqual(diffDecisionFor(50 * MiB + 1, 0).warning, true);
		assert.strictEqual(diffDecisionFor(80 * MiB, 0, 80).warning, false);
		assert.strictEqual(diffDecisionFor(81 * MiB, 0, 80).warning, true);
		assert.strictEqual(diffDecisionFor(80 * MiB, 0, 0).limitMB, DEFAULT_DIFF_LARGE_FILE_LIMIT_MB);
	});
});
