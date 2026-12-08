import * as assert from 'assert';

import { Range } from '../../core/ecuc/model';
import { buildPathLookup, resolvePath } from '../../core/ecuc/resolve';
import { scanFixture } from './modelTestUtils';

type BruteMatch = Range | 'ambiguous' | undefined;

/** The rule before D1, kept as the oracle: exact key, then a full suffix scan. */
function bruteResolve(index: Map<string, Range>, rawPath: string): Range | undefined {
	const segments = rawPath.split('/').filter((s) => s.length > 0);
	for (let start = 0; start < segments.length; start++) {
		const found = bruteCandidate(index, '/' + segments.slice(start).join('/'));
		if (found !== undefined) {
			return found === 'ambiguous' ? undefined : found;
		}
	}
	return undefined;
}

function bruteCandidate(index: Map<string, Range>, candidate: string): BruteMatch {
	const exact = index.get(candidate);
	if (exact !== undefined) {
		return exact;
	}
	const matches = [...index].filter(([key]) => key.endsWith(candidate));
	if (matches.length > 1) {
		return 'ambiguous';
	}
	return matches.length === 1 ? matches[0][1] : undefined;
}

suite('resolve (core)', () => {
	test('AC7: exact match wins', () => {
		const index = scanFixture('references.arxml').pathIndex;
		assert.deepStrictEqual(resolvePath(buildPathLookup(index), '/P/M/C1'), { start: 365, end: 518 });
		assert.deepStrictEqual(resolvePath(buildPathLookup(index), '/P/M/X/Dup'), { start: 694, end: 863 });
	});

	test('AC7: a unique suffix resolves', () => {
		const index = scanFixture('references.arxml').pathIndex;
		// `/M/C1` matches only `/P/M/C1`.
		assert.deepStrictEqual(resolvePath(buildPathLookup(index), '/M/C1'), { start: 365, end: 518 });
		// `/Y/Dup` matches only `/P/M/Y/Dup`.
		assert.deepStrictEqual(resolvePath(buildPathLookup(index), '/Y/Dup'), { start: 1107, end: 1276 });
		assert.deepStrictEqual(resolvePath(buildPathLookup(index), '/X/Dup'), { start: 694, end: 863 });
	});

	test('AC7: an ambiguous suffix resolves to nothing', () => {
		const index = scanFixture('references.arxml').pathIndex;
		assert.strictEqual(resolvePath(buildPathLookup(index), '/Dup'), undefined);
		assert.strictEqual(resolvePath(buildPathLookup(index), 'Dup'), undefined);
		assert.strictEqual(index.has('/P/M/X/Dup') && index.has('/P/M/Y/Dup'), true, 'fixture must be ambiguous');
	});

	test('AC7: an absent path resolves to nothing', () => {
		const index = scanFixture('references.arxml').pathIndex;
		assert.strictEqual(resolvePath(buildPathLookup(index), '/P/M/NotThere'), undefined);
		assert.strictEqual(resolvePath(buildPathLookup(index), '/Nope/Nope'), undefined);
		assert.strictEqual(resolvePath(buildPathLookup(index), ''), undefined);
		assert.strictEqual(resolvePath(buildPathLookup(index), '/'), undefined);
	});

	test('the dotted display path is never resolved', () => {
		const index = scanFixture('basic.arxml').pathIndex;
		assert.ok(index.has('/PkgA/ModA/ContA'), 'the raw path is indexed');
		assert.strictEqual(resolvePath(buildPathLookup(index), 'PkgA.ModA.ContA'), undefined);
		assert.strictEqual(resolvePath(buildPathLookup(index), 'PkgA/ModA/ContA'), index.get('/PkgA/ModA/ContA'));
	});

	test('the longest matching suffix of the target wins', () => {
		const index = new Map<string, Range>([
			['/A/B', { start: 1, end: 2 }],
			['/C/A/B', { start: 3, end: 4 }],
		]);
		// `/X/Y/C/A/B` -> the longest suffix that is an index key is `/C/A/B`.
		assert.deepStrictEqual(resolvePath(buildPathLookup(index), '/X/Y/C/A/B'), { start: 3, end: 4 });
		assert.deepStrictEqual(resolvePath(buildPathLookup(index), '/Q/A/B'), { start: 1, end: 2 });
		assert.deepStrictEqual(resolvePath(buildPathLookup(index), '/A/B'), { start: 1, end: 2 });
	});

	test('an ambiguous suffix refuses even when a shorter suffix would be unique', () => {
		const index = new Map<string, Range>([
			['/C/A/B', { start: 3, end: 4 }],
			['/D/A/B', { start: 5, end: 6 }],
		]);
		assert.strictEqual(resolvePath(buildPathLookup(index), '/Z/A/B'), undefined);
	});

	test('ROW-10 the indexed lookup matches the full path scan on every candidate', () => {
		const index = new Map<string, Range>();
		const paths: string[] = [];
		for (let module = 0; module < 3; module++) {
			for (let container = 0; container < 6; container++) {
				paths.push(`/Pkg/Module${module}/C${container}`);
				paths.push(`/Pkg/Module${module}/C${container}/Child`);
			}
			paths.push(`/Pkg/Module${module}/Dup`);
		}
		paths.forEach((path, slot) => index.set(path, { start: slot, end: slot + 1 }));

		// The rule before D1, kept here as the oracle.
		const brute = (rawPath: string): Range | undefined => bruteResolve(index, rawPath);

		const lookup = buildPathLookup(index);
		const probes = [
			...paths,
			...paths.map((path) => path.replace('/Pkg', '')),
			...paths.map((path) => path.slice(path.lastIndexOf('/'))),
			'/Pkg/Module0/Missing',
			'/Dup',
			'',
			'/'
		];
		for (const probe of probes) {
			assert.deepStrictEqual(resolvePath(lookup, probe), brute(probe), probe);
		}
	});
});
