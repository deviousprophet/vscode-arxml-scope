/**
 * Navigation parity: the engine's workspace index must answer the queries the
 * editor and the diff panel use exactly like the TypeScript oracle.
 *
 * The route under test is the one the host is being moved onto in B2b:
 * `index.replaceAll` feeds the engine, then definition/resolution/reverse
 * queries read it. `workspaceGolden.test.ts` pins the oracle to committed
 * answers; this suite pins the engine to the oracle.
 */

import * as assert from 'assert';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';

import { resolveDefinition } from '../../core/index/definitions';
import { buildFileIndex } from '../../core/index/indexBuilder';
import type { FileIndex } from '../../core/index/indexModel';
import { WorkspaceIndex } from '../../core/index/workspaceIndex';
import type { ElementResolution } from '../../core/index/workspaceIndex';
import { EngineClient } from '../../host/engine/engineClient';
import { enginePath } from '../../host/engine/engineLoader';
import { assertIndexParity } from './intentionalDifferences';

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
	uri?: string;
	index?: number;
	path?: string;
	sourceFile?: string;
	dest?: string;
	definitionRef?: string;
	clone?: boolean;
	result?: unknown;
}

interface Golden {
	fixtures: FixtureEntry[];
	mutations: Mutation[];
	queries: Query[];
}

function loadGolden(): Golden {
	return JSON.parse(readFileSync(GOLDEN, 'utf8')) as Golden;
}

function plain(value: unknown): unknown {
	return value === undefined ? null : (JSON.parse(JSON.stringify(value)) as unknown);
}

function applyMutation(file: FileIndex, mutation: Mutation): void {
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

type OracleAnswer = (index: WorkspaceIndex, query: Query) => unknown;

/** One handler per golden query kind; `Record` keeps the switch exhaustive. */
const ORACLE_ANSWERS: Record<Query['kind'], OracleAnswer> = {
	element: (index, query) => plain(index.element(query.path!)),
	resolveTarget: (index, query) => plain(index.resolveTarget(query.path!, query.dest, query.sourceFile)),
	resolveReferenceAt: (index, query) => plain(index.resolveReference(index.file(query.uri!)!.references[query.index!])),
	referencesForAt: (index, query) => plain(index.referencesFor(index.file(query.uri!)!.elements[query.index!])),
	definitionEntry: (index, query) => plain(index.definitionEntry(query.path!)),
	definitionInfo: (index, query) => plain(resolveDefinition(index, query.definitionRef!)),
	definitionCandidateCount: (index, query) => index.definitionCandidateCount(query.path!),
	definitionUsers: (index, query) => plain(index.definitionUsers(query.path!)),
	stats: (index) => plain(index.stats()),
	fileList: (index) => index.fileList().map((file) => file.uri),
	packageSources: (index) => Object.fromEntries(index.packageSources())
};

function oracleAnswer(index: WorkspaceIndex, query: Query): unknown {
	return ORACLE_ANSWERS[query.kind](index, query);
}

type EngineAnswer = (client: EngineClient, index: WorkspaceIndex, query: Query) => Promise<unknown>;

/** One handler per golden query kind, mirroring the oracle table. */
const ENGINE_ANSWERS: Record<Query['kind'], EngineAnswer> = {
	element: async (client, _index, query) => body(await client.request('index.element', { path: query.path })),
	resolveTarget: async (client, _index, query) =>
		body(
			await client.request('index.resolveTarget', {
				path: query.path,
				dest: query.dest,
				sourceFile: query.sourceFile
			})
		),
	resolveReferenceAt: async (client, index, query) =>
		body(
			await client.request('index.resolveReference', {
				reference: index.file(query.uri!)!.references[query.index!]
			})
		),
	referencesForAt: async (client, index, query) =>
		body(
			await client.request('index.referencesFor', {
				element: index.file(query.uri!)!.elements[query.index!]
			})
		),
	definitionEntry: async (client, _index, query) =>
		body(await client.request('index.definitionEntry', { definitionRef: query.path })),
	definitionInfo: async (client, _index, query) =>
		body(await client.request('index.definition', { definitionRef: query.definitionRef })),
	definitionCandidateCount: async (client, _index, query) =>
		body(await client.request('index.definitionCandidateCount', { definitionRef: query.path })),
	definitionUsers: async (client, _index, query) =>
		body(await client.request('index.definitionUsers', { definitionPath: query.path })),
	stats: async (client) => body(await client.request('index.stats')),
	fileList: async (client) => body(await client.request('index.fileList')),
	packageSources: async (client) => {
		const entries = body(await client.request('index.packageSources')) as Array<{
			path: string;
			files: string[];
		}>;
		return Object.fromEntries(entries.map((entry) => [entry.path, entry.files]));
	}
};

async function engineAnswer(client: EngineClient, index: WorkspaceIndex, query: Query): Promise<unknown> {
	return ENGINE_ANSWERS[query.kind](client, index, query);
}

function body(answer: { header: { ok?: boolean; reason?: unknown }; body: Buffer }): unknown {
	assert.ok(answer.header.ok, String(answer.header.reason ?? 'engine failed'));
	return JSON.parse(answer.body.toString('utf8')) as unknown;
}

function resolvedCopies(resolution: ElementResolution): readonly FileIndex['elements'][number][] {
	return 'ok' in resolution && resolution.ok ? resolution.copies : [];
}

async function startEngine(files: FileIndex[]): Promise<EngineClient> {
	const client = await EngineClient.start({ binary: enginePath(ROOT), root: ROOT });
	const answer = await client.request('index.replaceAll', {}, JSON.stringify(files));
	assert.ok(answer.header.ok, String(answer.header.reason ?? 'engine failed to load the workspace'));
	return client;
}

suite('navigation parity', () => {
	test('engine navigation queries match the TypeScript oracle', async () => {
		const golden = loadGolden();
		const files = buildFiles(golden);
		const index = new WorkspaceIndex();
		index.replaceAll(files);
		const client = await startEngine(files);
		try {
			for (const [queryIndex, query] of golden.queries.entries()) {
				const expected = oracleAnswer(index, query);
				const actual = await engineAnswer(client, index, query);
				assertIndexParity(
					`workspace:replaceAll:${queryIndex}:${query.kind}`,
					actual,
					expected
				);
			}
		} finally {
			client.dispose();
		}
	});

	async function assertDefinitionFollow(
		client: EngineClient,
		index: WorkspaceIndex,
		file: FileIndex,
		element: FileIndex['elements'][number]
	): Promise<void> {
		if (element.definitionRef === undefined) {
			return;
		}
		const expected = plain(resolveDefinition(index, element.definitionRef));
		const actual = body(await client.request('index.definition', { definitionRef: element.definitionRef }));
		assertIndexParity(`navigation:${file.uri}:${element.definitionRef}:definition`, actual, expected);
	}

	async function assertResolution(
		client: EngineClient,
		index: WorkspaceIndex,
		element: FileIndex['elements'][number]
	): Promise<ElementResolution> {
		const expected = plain(index.resolveTarget(element.path!, undefined, element.file)) as ElementResolution;
		const actual = body(
			await client.request('index.resolveTarget', { path: element.path, sourceFile: element.file })
		);
		assertIndexParity(`navigation:${element.file}:${element.path}:target`, actual, expected);
		return expected;
	}

	async function assertReferenceCopies(
		client: EngineClient,
		index: WorkspaceIndex,
		copies: readonly FileIndex['elements'][number][]
	): Promise<void> {
		for (const copy of copies) {
			const expected = plain(index.referencesFor(copy));
			const actual = body(await client.request('index.referencesFor', { element: copy }));
			assertIndexParity(`navigation:${copy.file}:${copy.range.start}:references`, actual, expected);
		}
	}

	/** Every element's definition and target, then each resolved copy's references. */
	async function assertEditorPath(client: EngineClient, index: WorkspaceIndex, files: FileIndex[]): Promise<void> {
		for (const file of files) {
			for (const element of file.elements) {
				await assertDefinitionFollow(client, index, file, element);
				if (element.path === undefined) {
					continue;
				}
				const resolution = await assertResolution(client, index, element);
				await assertReferenceCopies(client, index, resolvedCopies(resolution));
			}
		}
	}

	/** Each definition's lookup and the reverse list used to reveal its users. */
	async function assertDiffPath(client: EngineClient, index: WorkspaceIndex, files: FileIndex[]): Promise<void> {
		for (const definition of files.flatMap((file) => file.definitions)) {
			const expectedInfo = plain(resolveDefinition(index, definition.path));
			const actualInfo = body(await client.request('index.definition', { definitionRef: definition.path }));
			assertIndexParity(`navigation:diff:${definition.path}:definition`, actualInfo, expectedInfo);
			const expectedUsers = plain(index.definitionUsers(definition.path));
			const actualUsers = body(await client.request('index.definitionUsers', { definitionPath: definition.path }));
			assertIndexParity(`navigation:diff:${definition.path}:users`, actualUsers, expectedUsers);
		}
	}

	test('editor and diff navigation follow definitions and reverse references', async () => {
		const golden = loadGolden();
		const files = buildFiles(golden);
		const index = new WorkspaceIndex();
		index.replaceAll(files);
		const client = await startEngine(files);
		try {
			await assertEditorPath(client, index, files);
			await assertDiffPath(client, index, files);
		} finally {
			client.dispose();
		}
	});
});
