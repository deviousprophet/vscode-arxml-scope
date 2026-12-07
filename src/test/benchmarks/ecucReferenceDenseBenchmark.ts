/**
 * Reference-dense row-build benchmark.
 *
 * The row build is the primary fix target (design D1): the reported document
 * spent 94.4% of `buildRows` self time in `suffixMatches`, reached once per
 * reference row. This benchmark generates the same shape at runtime (no large
 * fixture in git) and fails when the build misses the acceptance target.
 */
import { SORT_EXCEPTIONS } from '../../core/ecuc/order';
import { buildRows } from '../../core/ecuc/renderRows';
import { scanEcucValues } from '../../core/ecuc/scanner';
import { benchmarkReporter, measureStage, retainedBytes } from './benchmarkUtils';
import {
	buildReferenceDenseArxml,
	REFERENCE_DENSE_TARGET_MS
} from './ecucReferenceDenseFixture';

const report = benchmarkReporter('ecuc-reference-dense');

function run(): void {
	if (typeof global.gc !== 'function') {
		throw new Error('Run with --expose-gc');
	}
	retainedBytes();
	const source = buildReferenceDenseArxml('left');
	const sourceMiB = Math.round(source.length / 1048576);
	const lines = source.split('\n').length;

	const scan = measureStage(() => scanEcucValues(source));
	const model = scan.value;
	const rows = measureStage(() =>
		buildRows(model, { sort: 'all', sortExcept: SORT_EXCEPTIONS }).rows
	);

	const counts = {
		modules: model.modules.length,
		containers: model.modules.flatMap((module) => module.containers).length,
		parameters: model.modules.flatMap((module) => module.containers).reduce(
			(total, container) => total + container.parameters.length,
			0
		),
		references: model.modules.flatMap((module) => module.containers).reduce(
			(total, container) => total + container.references.length,
			0
		),
		rows: rows.value.length
	};

	report({
		sourceMiB,
		status: 'ok',
		lines,
		pathIndex: model.pathIndex.size,
		scanMs: scan.elapsedMs,
		rowsMs: rows.elapsedMs,
		rowsRetainedMiB: rows.retainedMiB,
		...counts
	});

	if (rows.elapsedMs >= REFERENCE_DENSE_TARGET_MS) {
		throw new Error(
			`reference-dense rows took ${rows.elapsedMs}ms, acceptance target is < ${REFERENCE_DENSE_TARGET_MS}ms`
		);
	}
}

run();
