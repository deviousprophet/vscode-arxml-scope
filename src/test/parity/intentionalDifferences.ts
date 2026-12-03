/**
 * Recorded, intentional differences between the Rust engine index and the
 * TypeScript oracle.
 *
 * The index parity gate (`npm run parity:index`) fails on any engine/oracle
 * difference that is not listed in `intentional-differences.json`. Each entry
 * names the comparison (`id`) and explains why the difference is accepted, so
 * the gate stays explicit instead of silently widening its tolerance.
 *
 * Ids are stable comparison keys, not display text:
 * - `index:<fixture>` — per-file builder, fixture path below `src/test/fixtures`
 *   without the `.arxml` suffix.
 * - `workspace:<mode>:<queryIndex>:<kind>` — a committed workspace-golden query;
 *   the TypeScript edit-time navigation check uses `replaceAll`.
 * - `navigation:<file>:<element>:<surface>` — an editor/diff navigation check.
 *
 * The Rust golden tests read the same file, so a recorded difference passes
 * both sides of the gate; an unrecorded one fails with the first JSON path.
 */
import { isDeepStrictEqual } from 'node:util';
import { readFileSync } from 'node:fs';
import * as assert from 'node:assert';
import path from 'node:path';

interface RecordedDifference {
	/** Stable comparison id. See the module comment for the id shapes. */
	id: string;
	/** Why the Rust engine may differ from the TypeScript oracle here. */
	reason: string;
}

interface Manifest {
	differences?: RecordedDifference[];
}

const ROOT = path.resolve(__dirname, '..', '..', '..');
const MANIFEST = path.join(ROOT, 'src', 'test', 'parity', 'intentional-differences.json');

let cache: Map<string, RecordedDifference> | undefined;

/** The checked-in differences, validated once per test process. */
export function recordedDifferences(): Map<string, RecordedDifference> {
	if (cache !== undefined) {
		return cache;
	}
	const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8')) as Manifest;
	const entries = manifest.differences ?? [];
	const map = new Map<string, RecordedDifference>();
	for (const entry of entries) {
		assert.ok(entry.id.length > 0, 'a recorded difference needs a non-empty id');
		assert.ok(entry.reason.trim().length > 0, `${entry.id}: record why the difference is accepted`);
		assert.ok(!map.has(entry.id), `${entry.id}: recorded more than once`);
		map.set(entry.id, entry);
	}
	cache = map;
	return map;
}

function isObjectLike(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null;
}

/** True when the two values cannot be walked as matching object/array shapes. */
function shapeMismatch(actual: unknown, expected: unknown): boolean {
	if (!isObjectLike(actual) || !isObjectLike(expected)) {
		return true;
	}
	return Array.isArray(actual) !== Array.isArray(expected);
}

function firstKeyDifference(
	actual: Record<string, unknown>,
	expected: Record<string, unknown>,
	at: string
): string | undefined {
	const keys = new Set([...Object.keys(actual), ...Object.keys(expected)]);
	for (const key of keys) {
		const difference = firstDifference(actual[key], expected[key], `${at}/${key}`);
		if (difference !== undefined) {
			return difference;
		}
	}
	return undefined;
}

/**
 * The first differing JSON path, or `undefined` when the values are equal.
 * Kept local so the gate reports the same shape as the Rust tests.
 */
function atPath(at: string): string {
	return at || '/';
}

/** The first key that differs under `at`, or the path itself when none does. */
function firstDifferenceAt(
	actual: Record<string, unknown>,
	expected: Record<string, unknown>,
	at: string
): string {
	return firstKeyDifference(actual, expected, at) ?? atPath(at);
}

function firstDifference(
	actual: unknown,
	expected: unknown,
	at = ''
): string | undefined {
	if (isDeepStrictEqual(actual, expected)) {
		return undefined;
	}
	if (shapeMismatch(actual, expected)) {
		return `${atPath(at)}: ${JSON.stringify(expected)} != ${JSON.stringify(actual)}`;
	}
	return firstDifferenceAt(actual as Record<string, unknown>, expected as Record<string, unknown>, at);
}

/**
 * Assert that `actual` matches `expected` unless `id` is recorded as an
 * intentional difference. Unrecorded differences fail with the first JSON path
 * and the exact id to record.
 */
export function assertIndexParity(id: string, actual: unknown, expected: unknown): void {
	const difference = firstDifference(actual, expected);
	if (difference === undefined) {
		return;
	}
	const recorded = recordedDifferences().get(id);
	if (recorded !== undefined) {
		return;
	}
	assert.fail(
		`Unrecorded index parity difference at ${id}: ${difference}\n` +
			`If the difference is intentional, add {"id": ${JSON.stringify(id)}, "reason": "..."} ` +
			'to src/test/parity/intentional-differences.json.'
	);
}
