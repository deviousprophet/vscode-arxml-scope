/**
 * Coverage contract for the B3 index parity gate.
 *
 * `npm run parity:index` runs this suite together with the `index parity`,
 * `workspace index parity` and `navigation parity` suites. Those suites compare
 * the Rust engine with the TypeScript oracle; this suite fails when the golden
 * set stops covering a required surface, so the gate cannot pass by testing
 * less.
 *
 * The TypeScript index (`src/core/index`) remains the oracle and may only be
 * removed once `npm run parity:index` passes on this golden set and the checked
 * in `intentional-differences.json` is empty or reviewed. It is not removed in
 * 0.15.0.
 */
import * as assert from 'node:assert';
import { existsSync, readFileSync } from 'node:fs';
import * as path from 'node:path';

import { recordedDifferences } from './intentionalDifferences';

const ROOT = path.resolve(__dirname, '..', '..', '..');
const WORKSPACE_GOLDEN = path.join(
	ROOT,
	'rust',
	'arxml-core',
	'tests',
	'golden',
	'index',
	'workspace.json'
);
const FIXTURES = path.join(ROOT, 'src', 'test', 'fixtures');

interface Query {
	kind: string;
	result?: unknown;
}

interface Golden {
	fixtures: Array<{ fixture: string }>;
	queries: Query[];
}

function loadGolden(): Golden {
	return JSON.parse(readFileSync(WORKSPACE_GOLDEN, 'utf8')) as Golden;
}

suite('index parity gate', () => {
	test('the golden workspace covers every required index surface', () => {
		const golden = loadGolden();
		const kinds = new Set(golden.queries.map((query) => query.kind));
		for (const required of [
			// index elements
			'element',
			'stats',
			'fileList',
			'packageSources',
			// definitions
			'definitionEntry',
			'definitionInfo',
			'definitionCandidateCount',
			// copy-aware resolution
			'resolveTarget',
			// reverse map and navigation
			'referencesForAt',
			'resolveReferenceAt',
			'definitionUsers',
		]) {
			assert.ok(kinds.has(required), `the workspace golden no longer covers \`${required}\``);
		}
	});

	test('copy-aware resolution and the reverse map are exercised with real data', () => {
		const golden = loadGolden();
		const resolved = golden.queries.filter(
			(query) => query.kind === 'resolveTarget'
		);
		const multiCopy = resolved.some((query) => {
			const result = query.result as { copies?: unknown[] } | undefined;
			return Array.isArray(result?.copies) && result.copies.length > 1;
		});
		assert.ok(multiCopy, 'the golden needs a resolveTarget answer with more than one copy');

		const reverseMap = golden.queries.some(
			(query) => query.kind === 'definitionUsers' && Array.isArray(query.result) && query.result.length > 0
		);
		assert.ok(reverseMap, 'the golden needs a non-empty definitionUsers answer');
	});

	test('every committed per-file golden fixture is still on disk', () => {
		for (const entry of loadGolden().fixtures) {
			assert.ok(
				existsSync(path.join(FIXTURES, entry.fixture)),
				`missing fixture ${entry.fixture}`
			);
		}
	});

	test('recorded intentional differences are valid and reviewable', () => {
		for (const [id, difference] of recordedDifferences()) {
			assert.ok(id.length > 0, 'a recorded difference needs an id');
			assert.ok(difference.reason.trim().length > 0, `${id}: add a reason`);
		}
	});
});
