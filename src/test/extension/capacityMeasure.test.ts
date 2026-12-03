/**
 * Opt-in measurement of the extension-host cost behind `MAX_ECUC_DOCUMENT_BYTES`.
 *
 * Not part of the normal suite. Run after changing the row model or the large
 * fixture:
 *
 *   ARXML_SCOPE_CAPACITY=1 npx vscode-test --fgrep "CAPACITY-MEASURE" --timeout 120000
 *
 * The printed baseline and peak belong in `docs/contributor/TEST_PLAN.md`
 * (PERF-08). A 25.9 MiB pair is the measured stress case; the enforced limit is
 * smaller, so the assertion guards growth, not the fixture size.
 */
import * as assert from 'assert';

import { buildDiffDocument } from '../../core/diff/diffModel';
import { SORT_EXCEPTIONS } from '../../core/ecuc/order';
import { buildRows } from '../../core/ecuc/renderRows';
import { scanEcucValues } from '../../core/ecuc/scanner';
import { buildEcucArxml } from '../benchmarks/ecucLargeFixture';

/** The host budget the document limit is derived from. */
const MAX_HOST_GROWTH_BYTES = 512 * 1024 * 1024;

function mib(bytes: number): number {
	return Math.round((bytes / 1048576) * 10) / 10;
}

suite('capacity measurement (opt-in)', () => {
	test('CAPACITY-MEASURE extension-host RSS for a 25.9 MiB pair', function (this: Mocha.Context) {
		if (!process.env.ARXML_SCOPE_CAPACITY) {
			this.skip();
			return;
		}
		this.timeout(120000);
		const baseline = process.memoryUsage();
		const left = buildEcucArxml('left');
		const right = buildEcucArxml('right');
		const leftRows = buildRows(scanEcucValues(left), { sort: 'all', sortExcept: SORT_EXCEPTIONS }).rows;
		const rightRows = buildRows(scanEcucValues(right), { sort: 'all', sortExcept: SORT_EXCEPTIONS }).rows;
		const diff = buildDiffDocument(
			{ name: 'left.arxml', path: '/synthetic/left.arxml' },
			{ name: 'right.arxml', path: '/synthetic/right.arxml' },
			leftRows,
			rightRows
		);
		const peak = process.memoryUsage();
		console.log(`CAPACITY-MEASURE ${JSON.stringify({
			sourceMiB: mib(left.length),
			rows: leftRows.length,
			diffRows: diff.rows.length,
			baselineRssMiB: mib(baseline.rss),
			peakRssMiB: mib(peak.rss),
			peakHeapUsedMiB: mib(peak.heapUsed),
			growthMiB: mib(peak.rss - baseline.rss),
		})}`);
		assert.ok(
			peak.rss - baseline.rss < MAX_HOST_GROWTH_BYTES,
			'the scanned pair must stay inside the 512 MiB host growth budget'
		);
	});
});
