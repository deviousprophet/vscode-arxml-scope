/**
 * Diff parity: the engine's semantic diff must match the TypeScript reference.
 *
 * The engine is the production producer (`engine.computeDiff`); the TypeScript
 * builder in `src/core/diff/diffModel.ts` is the documented matching contract.
 * Every fixture is compared on paired row keys, full rows (ranges excluded),
 * summary, semanticSkipped and semanticLimitReason; a drift is a UI regression.
 */
import * as assert from 'assert';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { buildRows } from '../../core/ecuc/renderRows';
import { scanEcucValues } from '../../core/ecuc/scanner';
import { SORT_EXCEPTIONS } from '../../core/ecuc/order';
import { buildDiffDocument, type DiffDocument, type DiffOptions } from '../../core/diff/diffModel';
import { EngineClient } from '../../host/engine/engineClient';
import { createEngine } from '../../host/engine/coreEngine';
import { enginePath } from '../../host/engine/engineLoader';
import { buildEcucArxml } from '../benchmarks/ecucLargeFixture';

const ROOT = path.resolve(__dirname, '..', '..', '..');
const FIXTURES = path.join(ROOT, 'src', 'test', 'fixtures', 'semantic');
const OPEN_OPTIONS = { sort: 'all' as const, sortExcept: [...SORT_EXCEPTIONS] };

interface ParityCase {
	name: string;
	left: string;
	right: string;
	budget?: number;
}

function fixture(name: string): { left: string; right: string } {
	return {
		left: readFileSync(path.join(FIXTURES, `${name}.left.arxml`), 'utf8'),
		right: readFileSync(path.join(FIXTURES, `${name}.right.arxml`), 'utf8')
	};
}

function canaryContainers(prefix: string, count: number): string {
	const containers = Array.from(
		{ length: count },
		(_, at) =>
			`<ECUC-CONTAINER-VALUE><SHORT-NAME>${prefix}_${at}</SHORT-NAME><DEFINITION-REF DEST="ECUC-PARAM-CONF-CONTAINER-DEF">/D/Same</DEFINITION-REF><PARAMETER-VALUES></PARAMETER-VALUES></ECUC-CONTAINER-VALUE>`
	).join('');
	return (
		'<?xml version="1.0" encoding="UTF-8"?><AUTOSAR xmlns="http://autosar.org/schema/r4.0"><AR-PACKAGES><AR-PACKAGE><SHORT-NAME>P</SHORT-NAME><ELEMENTS>' +
		`<ECUC-MODULE-CONFIGURATION-VALUES><SHORT-NAME>M</SHORT-NAME><DEFINITION-REF DEST="ECUC-MODULE-DEF">/D/M</DEFINITION-REF><CONTAINERS>${containers}</CONTAINERS></ECUC-MODULE-CONFIGURATION-VALUES>` +
		'</ELEMENTS></AR-PACKAGE></AR-PACKAGES></AUTOSAR>'
	);
}

function canonical(value: unknown): unknown {
	if (Array.isArray(value)) {
		return value.map(canonical);
	}
	if (value !== null && typeof value === 'object') {
		const out: Record<string, unknown> = {};
		for (const key of Object.keys(value as Record<string, unknown>).sort()) {
			if (key === 'range') {
				continue;
			}
			out[key] = canonical((value as Record<string, unknown>)[key]);
		}
		return out;
	}
	return value;
}

function comparable(document: DiffDocument): string {
	return JSON.stringify(
		canonical({
			summary: document.summary,
			semanticSkipped: document.semanticSkipped,
			semanticLimitReason: document.semanticLimitReason ?? null,
			rows: document.rows
		})
	);
}

function pairedKeys(document: DiffDocument): string[] {
	return document.rows.map(
		(row) =>
			`${row.key}:${row.left === undefined ? '' : row.left.label}->${row.right === undefined ? '' : row.right.label}`
	);
}

function reference(leftText: string, rightText: string, options: DiffOptions): DiffDocument {
	return buildDiffDocument(
		{ name: 'left.arxml', path: '/work/left.arxml' },
		{ name: 'right.arxml', path: '/work/right.arxml' },
		buildRows(scanEcucValues(leftText)).rows,
		buildRows(scanEcucValues(rightText)).rows,
		undefined,
		undefined,
		undefined,
		options
	);
}

async function assertParity(client: EngineClient, entry: ParityCase): Promise<void> {
	const options: DiffOptions = { semanticMatching: true };
	if (entry.budget !== undefined) {
		options.semanticPairBudget = entry.budget;
	}
	const engine = createEngine(client, 'diff-parity');
	const leftId = await engine.openDocument('mem://diff-parity-left.arxml', () => entry.left, OPEN_OPTIONS);
	let rightId: number | undefined;
	try {
		rightId = await engine.openDocument('mem://diff-parity-right.arxml', () => entry.right, OPEN_OPTIONS);
		const actual = await engine.computeDiff(
			{ docId: leftId, name: 'left.arxml', path: '/work/left.arxml' },
			{ docId: rightId, name: 'right.arxml', path: '/work/right.arxml' },
			options
		);
		const expected = reference(entry.left, entry.right, options);
		assert.deepStrictEqual(pairedKeys(actual), pairedKeys(expected), `${entry.name}: paired row keys`);
		assert.strictEqual(actual.summary.changed, expected.summary.changed, `${entry.name}: summary.changed`);
		assert.strictEqual(actual.summary.added, expected.summary.added, `${entry.name}: summary.added`);
		assert.strictEqual(actual.summary.removed, expected.summary.removed, `${entry.name}: summary.removed`);
		assert.strictEqual(actual.summary.unchanged, expected.summary.unchanged, `${entry.name}: summary.unchanged`);
		assert.strictEqual(actual.summary.renamed, expected.summary.renamed, `${entry.name}: summary.renamed`);
		assert.strictEqual(actual.semanticSkipped, expected.semanticSkipped, `${entry.name}: semanticSkipped`);
		assert.strictEqual(
			actual.semanticLimitReason ?? null,
			expected.semanticLimitReason ?? null,
			`${entry.name}: semanticLimitReason`
		);
		assert.strictEqual(comparable(actual), comparable(expected), `${entry.name}: rows`);
	} finally {
		if (rightId !== undefined) {
			await engine.closeDocument(rightId);
		}
		await engine.closeDocument(leftId);
	}
}

function fixtureCases(): ParityCase[] {
	const rename = fixture('rename');
	const wholeToken = fixture('whole-token');
	const oversizedLeft = buildEcucArxml('left', { moduleCount: 1, containersPerModule: 36 });
	const oversizedRight = buildEcucArxml('right', { moduleCount: 1, containersPerModule: 36 });
	return [
		{ name: 'small rename', ...rename },
		{ name: 'small substitution', ...wholeToken },
		{ name: 'embedded rename', ...fixture('embed') },
		{ name: 'large rename', ...fixture('large') },
		{ name: 'new before', ...fixture('new-before') },
		{ name: 'rename budget', ...rename, budget: 1 },
		{ name: 'oversized module', left: oversizedLeft, right: oversizedRight },
		{
			name: 'oversized fallback bucket',
			left: canaryContainers('AAA', 501),
			right: canaryContainers('BBB', 501)
		}
	];
}

suite('diff parity (TypeScript reference vs engine)', () => {
	test('REC-33 small fixtures, budget and oversized buckets match', async function () {
		this.timeout(120_000);
		const binary = enginePath(ROOT);
		assert.ok(existsSync(binary), 'the engine is required by the test/package build; run npm run engine:build');
		const client = await EngineClient.start({ binary, root: ROOT });
		try {
			for (const entry of fixtureCases()) {
				await assertParity(client, entry);
			}
		} finally {
			client.dispose();
		}
	});

	test('REC-34 100 MB fixture matches', async function () {
		this.timeout(120_000);
		const binary = enginePath(ROOT);
		assert.ok(existsSync(binary), 'the engine is required by the test/package build; run npm run engine:build');
		const client = await EngineClient.start({ binary, root: ROOT });
		try {
			await assertParity(client, {
				name: '100 MB module fixture',
				left: buildEcucArxml('left', { moduleCount: 24, containersPerModule: 36 }),
				right: buildEcucArxml('right', { moduleCount: 24, containersPerModule: 36 })
			});
		} finally {
			client.dispose();
		}
	});
});
