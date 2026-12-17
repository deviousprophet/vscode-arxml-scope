/**
 * Navigation parity: the engine's workspace index answers the committed golden
 * queries. The workspace JSON is the oracle; there is no TypeScript index left
 * to recompute it, so every expected value comes from the checked-in file.
 */

import * as assert from 'assert';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';

import type { FileIndex, IndexDefinition, IndexElement } from '../../core/index/indexModel';
import { createWorkspaceView, type ElementResolution } from '../../core/index/workspaceView';
import { EngineClient } from '../../host/engine/engineClient';
import { enginePath } from '../../host/engine/engineLoader';
import { assertIndexParity } from './intentionalDifferences';

const ROOT = path.resolve(__dirname, '..', '..', '..');
const GOLDEN = path.join(ROOT, 'rust', 'arxml-core', 'tests', 'golden', 'index', 'workspace.json');
const FIXTURES = path.join(ROOT, 'src', 'test', 'fixtures');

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
	kind:
		| 'element'
		| 'resolveTarget'
		| 'resolveReferenceAt'
		| 'referencesForAt'
		| 'definitionEntry'
		| 'definitionInfo'
		| 'definitionCandidateCount'
		| 'definitionUsers'
		| 'stats'
		| 'fileList'
		| 'packageSources';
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

function body(answer: { header: { ok?: boolean; reason?: unknown }; body: Buffer }): unknown {
	assert.ok(answer.header.ok, String(answer.header.reason ?? 'engine failed'));
	return JSON.parse(answer.body.toString('utf8')) as unknown;
}

function fixtureText(entry: FixtureEntry): string {
	return readFileSync(path.join(FIXTURES, entry.fixture), 'utf8');
}

function engineFailure(answer: { header: { reason?: unknown } }): string {
	return String(answer.header.reason ?? 'engine failed');
}

/** Applies one recorded mutation through the engine and returns the new snapshot. */
async function applyMutation(client: EngineClient, files: FileIndex[], mutation: Mutation): Promise<FileIndex[]> {
	const file = files.find((entry) => entry.uri === mutation.uri);
	if (file === undefined) {
		return files;
	}
	for (const element of file.elements) {
		if (element.path === mutation.path) {
			element.definitionRef = mutation.definitionRef;
		}
	}
	const replace = await client.request('index.replaceAll', {}, JSON.stringify(files), 60_000);
	assert.ok(replace.header.ok, engineFailure(replace));
	return body(await client.request('index.snapshot')) as FileIndex[];
}

/** Loads the golden fixtures into the engine, then applies the recorded mutations. */
async function startEngine(golden: Golden): Promise<{ client: EngineClient; files: FileIndex[] }> {
	const client = await EngineClient.start({ binary: enginePath(ROOT), root: ROOT });
	const texts = golden.fixtures.map((entry) => ({ uri: entry.uri, text: fixtureText(entry) }));
	const answer = await client.request('index.loadMany', { reset: true }, JSON.stringify(texts), 120_000);
	assert.ok(answer.header.ok, String(answer.header.reason ?? 'engine failed to load the workspace'));
	let files = body(await client.request('index.snapshot')) as FileIndex[];
	for (const mutation of golden.mutations) {
		files = await applyMutation(client, files, mutation);
	}
	return { client, files };
}

function fileOf(files: readonly FileIndex[], uri: string): FileIndex {
	const file = files.find((entry) => entry.uri === uri);
	assert.ok(file !== undefined, `snapshot is missing ${uri}`);
	return file;
}

type EngineAnswer = (client: EngineClient, files: readonly FileIndex[], query: Query) => Promise<unknown>;

/** One handler per golden query kind. */
const ENGINE_ANSWERS: Record<Query['kind'], EngineAnswer> = {
	element: async (client, _files, query) => body(await client.request('index.element', { path: query.path })),
	resolveTarget: async (client, _files, query) =>
		body(
			await client.request('index.resolveTarget', {
				path: query.path,
				dest: query.dest,
				sourceFile: query.sourceFile
			})
		),
	resolveReferenceAt: async (client, files, query) =>
		body(
			await client.request('index.resolveReference', {
				reference: fileOf(files, query.uri!).references[query.index!]
			})
		),
	referencesForAt: async (client, files, query) =>
		body(
			await client.request('index.referencesFor', {
				element: fileOf(files, query.uri!).elements[query.index!]
			})
		),
	definitionEntry: async (client, _files, query) =>
		body(await client.request('index.definitionEntry', { definitionRef: query.path })),
	definitionInfo: async (client, _files, query) =>
		body(await client.request('index.definition', { definitionRef: query.definitionRef })),
	definitionCandidateCount: async (client, _files, query) =>
		body(await client.request('index.definitionCandidateCount', { definitionRef: query.path })),
	definitionUsers: async (client, _files, query) =>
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

/** Every element's definition and target, then each resolved copy's references. */
async function assertElements(client: EngineClient, files: readonly FileIndex[]): Promise<void> {
	for (const file of files) {
		for (const element of file.elements) {
			await assertDefinitionFollow(client, element);
			if (element.path !== undefined) {
				await assertResolution(client, element);
			}
		}
	}
}

async function assertDefinitions(client: EngineClient, files: readonly FileIndex[]): Promise<void> {
	for (const definition of files.flatMap((file) => file.definitions)) {
		await assertDefinition(client, definition);
	}
}

suite('navigation parity', () => {
	test('engine navigation queries match the committed golden answers', async () => {
		const golden = loadGolden();
		const { client, files } = await startEngine(golden);
		try {
			for (const [queryIndex, query] of golden.queries.entries()) {
				const actual = await ENGINE_ANSWERS[query.kind](client, files, query);
				assertIndexParity(`workspace:replaceAll:${queryIndex}:${query.kind}`, actual, query.result);
			}
		} finally {
			client.dispose();
		}
	});

	test('editor and diff navigation answer for every element and definition', async () => {
		const golden = loadGolden();
		const { client, files } = await startEngine(golden);
		try {
			await assertElements(client, files);
			await assertDefinitions(client, files);
		} finally {
			client.dispose();
		}
	});

	test('the validation view keeps the engine resolution semantics', async () => {
		const golden = loadGolden();
		const { client, files } = await startEngine(golden);
		const view = createWorkspaceView(files);
		try {
			for (const file of files) {
				for (const definition of file.definitions) {
					const engine = body(
						await client.request('index.definitionEntry', { definitionRef: definition.path })
					);
					assertIndexParity(
						`validation:${file.uri}:${definition.path}:definition`,
						engine,
						view.definitionEntry(definition.path)
					);
				}
				for (const reference of file.references) {
					const engine = body(await client.request('index.resolveReference', { reference }));
					assertIndexParity(
						`validation:${file.uri}:${reference.range.start}:reference`,
						engine,
						view.resolveReference(reference)
					);
				}
			}
		} finally {
			client.dispose();
		}
	});
});

function assertDefinitionInfo(
	info: { type?: string; file?: string } | null,
	definitionRef: string,
	count: number
): void {
	if (count !== 1) {
		assert.strictEqual(info, null, `${definitionRef}: ${count} candidates is not a single definition`);
		return;
	}
	assert.ok(
		info !== null && typeof info.type === 'string' && typeof info.file === 'string',
		`${definitionRef}: one candidate must have an info answer`
	);
}

async function assertDefinitionFollow(client: EngineClient, element: IndexElement): Promise<void> {
	if (element.definitionRef === undefined) {
		return;
	}
	const count = body(
		await client.request('index.definitionCandidateCount', { definitionRef: element.definitionRef })
	) as number;
	assert.ok(Number.isInteger(count) && count >= 0, `${element.definitionRef}: no candidate count`);
	const info = body(await client.request('index.definition', { definitionRef: element.definitionRef })) as
		| { type?: string; file?: string }
		| null;
	assertDefinitionInfo(info, element.definitionRef, count);
}

function assertResolutionOutcome(resolution: ElementResolution, path: string | undefined): void {
	assert.ok(
		resolution.ok || resolution.reason === 'ambiguous',
		`${path}: ${resolution.ok ? '' : resolution.reason}`
	);
}

async function assertResolution(client: EngineClient, element: IndexElement): Promise<void> {
	const resolution = body(
		await client.request('index.resolveTarget', { path: element.path, sourceFile: element.file })
	) as ElementResolution;
	assertResolutionOutcome(resolution, element.path);
	if (!resolution.ok) {
		return;
	}
	assert.ok(resolution.copies.length > 0, `${element.path}: no copies`);
	for (const copy of resolution.copies) {
		const references = body(await client.request('index.referencesFor', { element: copy })) as unknown;
		assert.ok(Array.isArray(references), `${element.path}: references are not a list`);
	}
}

async function assertDefinition(client: EngineClient, definition: IndexDefinition): Promise<void> {
	const info = body(await client.request('index.definition', { definitionRef: definition.path })) as
		| { type?: string }
		| null;
	assert.ok(info !== null && typeof info.type === 'string', definition.path);
	const users = body(await client.request('index.definitionUsers', { definitionPath: definition.path })) as unknown;
	assert.ok(Array.isArray(users), `${definition.path}: users are not a list`);
}
