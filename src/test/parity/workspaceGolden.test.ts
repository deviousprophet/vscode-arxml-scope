/**
 * Workspace-index parity: the TypeScript `WorkspaceIndex` oracle against the
 * committed golden answers that `rust/arxml-core/tests/workspace_golden.rs`
 * pins for the Rust port.
 *
 * The golden file is generated from this oracle. Recomputing every answer here
 * keeps the committed file honest; the Rust test then compares its own output
 * with the same answers, so neither side can drift alone.
 */

import * as assert from 'assert';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { TextDecoder } from 'node:util';

import { compileExcludes } from '../../core/index/glob';
import type { FileIndex } from '../../core/index/indexModel';
import { buildFileIndex } from '../../core/index/indexBuilder';
import { WorkspaceIndex } from '../../core/index/workspaceIndex';
import { resolveDefinition } from '../../core/index/definitions';
import { detectEncoding } from '../../core/text/encoding';

const ROOT = path.resolve(__dirname, '..', '..', '..');
const GOLDEN = path.join(ROOT, 'rust', 'arxml-core', 'tests', 'golden', 'index', 'workspace.json');

interface FixtureEntry {
	uri: string;
	fixture: string;
}

interface Mutation {
	uri: string;
	path: string;
	definitionRef: string;
}

interface Query {
	kind: string;
	path?: string;
	uri?: string;
	index?: number;
	sourceFile?: string;
	dest?: string;
	definitionRef?: string;
	clone?: boolean;
	result: unknown;
}

interface ExcludeCase {
	patterns: string[];
	paths: string[];
	matches: boolean[];
}

interface EncodingCase {
	bytes: number[];
	detected: { label: string; bomBytes: number } | null;
}

interface DecodeCase {
	bytes: number[];
	text: string;
}

interface Golden {
	fixtures: FixtureEntry[];
	mutations: Mutation[];
	queries: Query[];
	excludes: ExcludeCase[];
	encodings: EncodingCase[];
	decodes: DecodeCase[];
}

function plain(value: unknown): unknown {
	return value === undefined ? null : (JSON.parse(JSON.stringify(value)) as unknown);
}

function loadGolden(): Golden {
	return JSON.parse(readFileSync(GOLDEN, 'utf8')) as Golden;
}

function applyMutation(file: FileIndex, mutation: Golden['mutations'][number]): void {
	if (file.uri !== mutation.uri) {
		return;
	}
	for (const element of file.elements) {
		if (element.path === mutation.path) {
			element.definitionRef = mutation.definitionRef;
		}
	}
}

function buildFiles(golden: Golden): FileIndex[] {
	const files = golden.fixtures.map((entry) =>
		buildFileIndex(entry.uri, readFileSync(path.join(ROOT, 'src', 'test', 'fixtures', entry.fixture), 'utf8'))
	);
	for (const mutation of golden.mutations) {
		for (const file of files) {
			applyMutation(file, mutation);
		}
	}
	return files;
}

type QueryAnswer = (index: WorkspaceIndex, query: Query) => unknown;

/** One handler per golden query kind; `Record` keeps the switch exhaustive. */
const QUERY_ANSWERS: Record<Query['kind'], QueryAnswer> = {
	element: (index, query) => plain(index.element(query.path!)),
	resolveTarget: (index, query) => plain(index.resolveTarget(query.path!, query.dest, query.sourceFile)),
	resolveReferenceAt: (index, query) => plain(index.resolveReference(index.file(query.uri!)!.references[query.index!])),
	referencesForAt: (index, query) => {
		const element = index.file(query.uri!)!.elements[query.index!];
		const target = query.clone === true ? (JSON.parse(JSON.stringify(element)) as typeof element) : element;
		return plain(index.referencesFor(target));
	},
	definitionEntry: (index, query) => plain(index.definitionEntry(query.path!)),
	definitionInfo: (index, query) => plain(resolveDefinition(index, query.definitionRef!)),
	definitionCandidateCount: (index, query) => index.definitionCandidateCount(query.path!),
	definitionUsers: (index, query) => plain(index.definitionUsers(query.path!)),
	stats: (index) => plain(index.stats()),
	fileList: (index) => index.fileList().map((file) => file.uri),
	packageSources: (index) => Object.fromEntries(index.packageSources())
};

function answer(index: WorkspaceIndex, query: Query): unknown {
	return QUERY_ANSWERS[query.kind](index, query);
}

function assertAnswers(index: WorkspaceIndex, golden: Golden, mode: string): void {
	for (const query of golden.queries) {
		assert.deepStrictEqual(answer(index, query), query.result, `${mode}: ${JSON.stringify(query).slice(0, 160)}`);
	}
}

suite('workspace index parity', () => {
	test('a full replace matches the TypeScript workspace index', () => {
		const golden = loadGolden();
		const index = new WorkspaceIndex();
		index.replaceAll(buildFiles(golden));
		assertAnswers(index, golden, 'replaceAll');
	});

	test('shape-preserving upserts keep the incremental reverse map', () => {
		const golden = loadGolden();
		const files = buildFiles(golden);
		const index = new WorkspaceIndex();
		index.replaceAll(files);
		assertAnswers(index, golden, 'replaceAll before upsert');
		for (const file of files) {
			index.upsert(file);
		}
		assertAnswers(index, golden, 'upsert');
		assert.strictEqual(index.referenceMapBuildCount, 1, 'a shape-preserving upsert must not rebuild the reverse map');
	});

	test('upserts from an empty index match the golden answers', () => {
		const golden = loadGolden();
		const index = new WorkspaceIndex();
		for (const file of buildFiles(golden)) {
			index.upsert(file);
		}
		assertAnswers(index, golden, 'fromEmpty');
	});

	test('updated content matches a fresh full rebuild in both engines', () => {
		const golden = loadGolden();
		const files = buildFiles(golden);
		const index = new WorkspaceIndex();
		index.replaceAll(files);
		assertAnswers(index, golden, 'before changed upsert');

		const replacement = buildFileIndex('file:///references-b.arxml', readFileSync(path.join(ROOT, 'src', 'test', 'fixtures', 'suffixes.arxml'), 'utf8'));
		index.upsert(replacement);

		const rebuilt = new WorkspaceIndex();
		rebuilt.replaceAll(files.filter((file) => file.uri !== replacement.uri).concat([replacement]));
		for (const query of golden.queries) {
			if (query.uri === replacement.uri) {
				continue;
			}
			assert.deepStrictEqual(answer(index, query), answer(rebuilt, query), `changed upsert: ${query.kind}`);
		}
	});

	test('removal matches a fresh full rebuild', () => {
		const golden = loadGolden();
		const files = buildFiles(golden);
		const removed = 'file:///suffixes.arxml';
		const index = new WorkspaceIndex();
		index.replaceAll(files);
		assert.strictEqual(index.remove(removed), true);

		const rebuilt = new WorkspaceIndex();
		rebuilt.replaceAll(files.filter((file) => file.uri !== removed));
		for (const query of golden.queries) {
			if (query.uri === removed) {
				continue;
			}
			assert.deepStrictEqual(answer(index, query), answer(rebuilt, query), `removal: ${query.kind}`);
		}
	});

	test('exclude globs match the TypeScript matcher', () => {
		const golden = loadGolden();
		for (const entry of golden.excludes) {
			const matcher = compileExcludes(entry.patterns);
			assert.deepStrictEqual(
				entry.paths.map((relative) => matcher(relative)),
				entry.matches
			);
		}
	});

	test('encoding detection and decoding match the golden cases', () => {
		const golden = loadGolden();
		for (const entry of golden.encodings) {
			const bytes = Uint8Array.from(entry.bytes);
			assert.deepStrictEqual(plain(detectEncoding(bytes) ?? null), entry.detected);
		}
		for (const entry of golden.decodes) {
			const bytes = Uint8Array.from(entry.bytes);
			const detected = detectEncoding(bytes);
			assert.ok(detected !== undefined, `decode case has no encoding: ${entry.bytes.join(',')}`);
			const text = new TextDecoder(detected.label).decode(bytes.subarray(detected.bomBytes));
			assert.strictEqual(text, entry.text);
		}
	});
});
