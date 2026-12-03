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

function buildFiles(golden: Golden): FileIndex[] {
	const files = golden.fixtures.map((entry) =>
		buildFileIndex(entry.uri, readFileSync(path.join(ROOT, 'src', 'test', 'fixtures', entry.fixture), 'utf8'))
	);
	for (const mutation of golden.mutations) {
		for (const file of files) {
			if (file.uri !== mutation.uri) {
				continue;
			}
			for (const element of file.elements) {
				if (element.path === mutation.path) {
					element.definitionRef = mutation.definitionRef;
				}
			}
		}
	}
	return files;
}

function oracleAnswer(index: WorkspaceIndex, query: Query): unknown {
	switch (query.kind) {
		case 'element':
			return plain(index.element(query.path!));
		case 'resolveTarget':
			return plain(index.resolveTarget(query.path!, query.dest, query.sourceFile));
		case 'resolveReferenceAt':
			return plain(index.resolveReference(index.file(query.uri!)!.references[query.index!]));
		case 'referencesForAt':
			return plain(index.referencesFor(index.file(query.uri!)!.elements[query.index!]));
		case 'definitionEntry':
			return plain(index.definitionEntry(query.path!));
		case 'definitionInfo':
			return plain(resolveDefinition(index, query.definitionRef!));
		case 'definitionCandidateCount':
			return index.definitionCandidateCount(query.path!);
		case 'definitionUsers':
			return plain(index.definitionUsers(query.path!));
		case 'stats':
			return plain(index.stats());
		case 'fileList':
			return index.fileList().map((file) => file.uri);
		case 'packageSources':
			return Object.fromEntries(index.packageSources());
		default:
			throw new Error(`unknown golden query ${query.kind}`);
	}
}

async function engineAnswer(
	client: EngineClient,
	index: WorkspaceIndex,
	query: Query
): Promise<unknown> {
	switch (query.kind) {
		case 'element':
			return body(await client.request('index.element', { path: query.path }));
		case 'resolveTarget':
			return body(
				await client.request('index.resolveTarget', {
					path: query.path,
					dest: query.dest,
					sourceFile: query.sourceFile,
				})
			);
		case 'resolveReferenceAt':
			return body(
				await client.request('index.resolveReference', {
					reference: index.file(query.uri!)!.references[query.index!],
				})
			);
		case 'referencesForAt':
			return body(
				await client.request('index.referencesFor', {
					element: index.file(query.uri!)!.elements[query.index!],
				})
			);
		case 'definitionEntry':
			return body(await client.request('index.definitionEntry', { definitionRef: query.path }));
		case 'definitionInfo':
			return body(await client.request('index.definition', { definitionRef: query.definitionRef }));
		case 'definitionCandidateCount':
			return body(await client.request('index.definitionCandidateCount', { definitionRef: query.path }));
		case 'definitionUsers':
			return body(await client.request('index.definitionUsers', { definitionPath: query.path }));
		case 'stats':
			return body(await client.request('index.stats'));
		case 'fileList':
			return body(await client.request('index.fileList'));
		case 'packageSources': {
			const entries = body(await client.request('index.packageSources')) as Array<{
				path: string;
				files: string[];
			}>;
			return Object.fromEntries(entries.map((entry) => [entry.path, entry.files]));
		}
		default:
			throw new Error(`unknown engine query ${query.kind}`);
	}
}

function body(answer: { header: { ok?: boolean; reason?: unknown }; body: Buffer }): unknown {
	assert.ok(answer.header.ok, String(answer.header.reason ?? 'engine failed'));
	return JSON.parse(answer.body.toString('utf8')) as unknown;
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

	test('editor and diff navigation follow definitions and reverse references', async () => {
		const golden = loadGolden();
		const files = buildFiles(golden);
		const index = new WorkspaceIndex();
		index.replaceAll(files);
		const client = await startEngine(files);
		try {
			// Editor path: a value element resolves to its definition, then each
			// copy of its target resolves back to the references pointing at it.
			for (const file of files) {
				for (const element of file.elements) {
					if (element.definitionRef !== undefined) {
						const expected = plain(resolveDefinition(index, element.definitionRef));
						const actual = body(
							await client.request('index.definition', { definitionRef: element.definitionRef })
						);
						assertIndexParity(
							`navigation:${file.uri}:${element.definitionRef}:definition`,
							actual,
							expected
						);
					}
					if (element.path === undefined) {
						continue;
					}
					const expectedResolution = plain(
						index.resolveTarget(element.path!, undefined, element.file)
					) as ElementResolution;
					const actualResolution = body(
						await client.request('index.resolveTarget', {
							path: element.path,
							sourceFile: element.file,
						})
					);
					assertIndexParity(
						`navigation:${element.file}:${element.path}:target`,
						actualResolution,
						expectedResolution
					);
					if (!('ok' in expectedResolution) || !expectedResolution.ok) {
						continue;
					}
					for (const copy of expectedResolution.copies) {
						const expectedReferences = plain(index.referencesFor(copy));
						const actualReferences = body(
							await client.request('index.referencesFor', { element: copy })
						);
						assertIndexParity(
							`navigation:${copy.file}:${copy.range.start}:references`,
							actualReferences,
							expectedReferences
						);
					}
				}
			}

			// Diff path: each cell's DEFINITION-REF drives the same definition lookup
			// and the reverse list used to reveal the definition's users.
			for (const definition of files.flatMap((file) => file.definitions)) {
				const expectedInfo = plain(resolveDefinition(index, definition.path));
				const actualInfo = body(
					await client.request('index.definition', { definitionRef: definition.path })
				);
				assertIndexParity(
					`navigation:diff:${definition.path}:definition`,
					actualInfo,
					expectedInfo
				);
				const expectedUsers = plain(index.definitionUsers(definition.path));
				const actualUsers = body(
					await client.request('index.definitionUsers', { definitionPath: definition.path })
				);
				assertIndexParity(
					`navigation:diff:${definition.path}:users`,
					actualUsers,
					expectedUsers
				);
			}
		} finally {
			client.dispose();
		}
	});
});
