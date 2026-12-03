/**
 * B2b: the host index path through the engine workspace.
 *
 * The engine owns the index; this suite pins the host side of that contract:
 * reads reach the engine as upserts, workspace changes reach it as upserts and
 * removals, navigation asks the engine first, and a restarted process gets one
 * lazy replay before the next answer. The local index is only the fallback.
 */
import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

import { buildFileIndex } from '../../core/index/indexBuilder';
import { buildRows } from '../../core/ecuc/renderRows';
import { scanEcucValues } from '../../core/ecuc/scanner';
import { resolveDefinition } from '../../core/index/definitions';
import { WorkspaceIndex } from '../../core/index/workspaceIndex';
import type { DefinitionInfo } from '../../core/index/definitions';
import type {
	FileIndex,
	IndexDefinition,
	IndexElement,
	IndexReference,
	IndexStats
} from '../../core/index/indexModel';
import type { ElementResolution } from '../../core/index/workspaceIndex';
import { createEngine } from '../../host/engine/coreEngine';
import type { CoreEngine } from '../../host/engine/coreEngine';
import { EngineClient } from '../../host/engine/engineClient';
import { enginePath } from '../../host/engine/engineLoader';
import { EngineWorkspace, type WorkspaceEngine } from '../../host/engine/engineWorkspace';
import type { EngineStateListener } from '../../host/engine/engineHealth';
import { IndexService } from '../../host/indexService';
import { repoRoot } from './testUtils';

function fileOf(uri: string): FileIndex {
	return { uri, packages: [], elements: [], references: [], definitions: [] };
}

const DEFINITION: DefinitionInfo = {
	kind: 'ECUC-INTEGER-PARAM-DEF',
	type: 'Integer',
	file: 'file:///engine-def.arxml',
	fileName: 'engine-def.arxml'
};

const ENTRY: IndexDefinition = {
	path: '/Pack/Def',
	kind: 'ECUC-INTEGER-PARAM-DEF',
	shortName: 'Def',
	file: 'file:///engine-def.arxml',
	range: { start: 0, end: 7 }
};

class FakeWorkspaceEngine implements WorkspaceEngine {
	public readonly replacements: Array<readonly FileIndex[]> = [];
	public readonly upserts: FileIndex[] = [];
	public readonly removals: string[] = [];
	public readonly loads: string[] = [];
	public readonly bulkLoads: Array<readonly { uri: string; text: string }[]> = [];
	public readonly snapshotFiles: FileIndex[] = [];
	public fail = false;
	public restartDuringNextResolve = false;
	private listener?: EngineStateListener;

	/** Distinguishable answers, so a test can tell the engine path from the fallback. */
	public async replaceWorkspace(files: readonly FileIndex[]): Promise<void> {
		this.throwIfFailed();
		this.replacements.push(files);
		this.snapshotFiles.splice(0, this.snapshotFiles.length, ...files);
	}

	public async upsertWorkspace(file: FileIndex): Promise<void> {
		this.throwIfFailed();
		this.upserts.push(file);
	}

	public async loadWorkspace(uri: string, _text: string): Promise<FileIndex> {
		this.throwIfFailed();
		this.loads.push(uri);
		const file = fileOf(uri);
		this.snapshotFiles.push(file);
		return file;
	}

	public async loadWorkspaceMany(
		files: readonly { uri: string; text: string }[],
		reset: boolean
	): Promise<FileIndex[]> {
		this.throwIfFailed();
		this.bulkLoads.push(files);
		if (reset) {
			this.snapshotFiles.splice(0, this.snapshotFiles.length);
		}
		const loaded = files.map((file) => fileOf(file.uri));
		this.snapshotFiles.push(...loaded);
		return loaded;
	}

	public async workspaceSnapshot(): Promise<FileIndex[]> {
		this.throwIfFailed();
		return [...this.snapshotFiles];
	}

	public async removeWorkspace(uri: string): Promise<void> {
		this.throwIfFailed();
		this.removals.push(uri);
	}

	public async workspaceStats(): Promise<IndexStats> {
		this.throwIfFailed();
		return { files: 1, elements: 1, references: 0, definitions: 1, packages: 0 };
	}

	public async workspaceElement(path: string): Promise<IndexElement | undefined> {
		this.throwIfFailed();
		return { kind: 'container', path, file: 'file:///engine.arxml', range: { start: 0, end: 1 } };
	}

	public async resolveWorkspaceTarget(): Promise<ElementResolution> {
		this.throwIfFailed();
		if (this.restartDuringNextResolve) {
			this.restartDuringNextResolve = false;
			this.restart();
			return { ok: false, reason: 'absent', path: '/a/target' };
		}
		return {
			ok: true,
			element: { kind: 'container', path: '/engine/target', file: 'file:///engine.arxml', range: { start: 0, end: 1 } },
			copies: []
		};
	}

	public async workspaceReferencesFor(): Promise<IndexReference[]> {
		this.throwIfFailed();
		return [{ kind: 'reference', file: 'file:///engine-ref.arxml', range: { start: 2, end: 3 }, contextPaths: [] }];
	}

	public async workspaceDefinition(): Promise<DefinitionInfo | undefined> {
		this.throwIfFailed();
		return DEFINITION;
	}

	public async workspaceDefinitionEntry(): Promise<IndexDefinition | undefined> {
		this.throwIfFailed();
		return ENTRY;
	}

	public async workspaceDefinitionCandidateCount(): Promise<number> {
		this.throwIfFailed();
		return 2;
	}

	public async workspaceDefinitionUsers(): Promise<Array<IndexElement | IndexReference>> {
		this.throwIfFailed();
		return [{ kind: 'reference', file: 'file:///engine-user.arxml', range: { start: 4, end: 5 }, contextPaths: [] }];
	}

	public onDidChangeState(listener: EngineStateListener): { dispose(): void } {
		this.listener = listener;
		return { dispose: () => undefined };
	}

	public restart(): void {
		this.listener?.({ state: 'running' });
	}

	private throwIfFailed(): void {
		if (this.fail) {
			throw new Error('engine unavailable');
		}
	}
}

suite('engine workspace (extension)', () => {
	test('a restarted process is replayed once, before the next answer', async () => {
		const engine = new FakeWorkspaceEngine();
		const files = [fileOf('file:///a.arxml')];
		const workspace = new EngineWorkspace(engine, () => files);

		const resolution = await workspace.resolveTarget('/a/target');
		assert.strictEqual(resolution.ok, true);
		assert.deepStrictEqual(engine.replacements, [files], 'the first answer replays the snapshot');

		await workspace.upsert(fileOf('file:///b.arxml'));
		assert.strictEqual(engine.replacements.length, 1, 'an ordinary change does not replay');
		assert.deepStrictEqual(engine.upserts.map((file) => file.uri), ['file:///b.arxml']);

		engine.restart();
		await workspace.definitionUsers('/a/def');
		assert.deepStrictEqual(engine.replacements, [files, files], 'the new process gets the snapshot once');
	});

	test('a crash during a query replays and repeats the query', async () => {
		const engine = new FakeWorkspaceEngine();
		const files = [fileOf('file:///a.arxml')];
		const workspace = new EngineWorkspace(engine, () => files);
		engine.restartDuringNextResolve = true;

		const resolution = await workspace.resolveTarget('/a/target');
		assert.strictEqual(resolution.ok, true, 'the retried answer is not from the new empty workspace');
		assert.strictEqual(engine.replacements.length, 2, 'the replay happens before the repeat');
	});

	test('engine answers win and a failed engine falls back to the local index', async () => {
		const folder = vscode.workspace.workspaceFolders?.[0];
		assert.ok(folder, 'the test host has a workspace folder');
		const uri = vscode.Uri.file(path.join(folder!.uri.fsPath, 'b2b-navigation.arxml'));
		fs.writeFileSync(uri.fsPath, '<AR-PACKAGES></AR-PACKAGES>');
		const engine = new FakeWorkspaceEngine();
		const service = new IndexService(async () => fileOf(uri.toString()), undefined, engine);

		try {
			await service.reindexFile(uri, false);
			await service.whenEngineIndexSynced();
			assert.deepStrictEqual(engine.loads, [uri.toString()]);
			assert.strictEqual(service.workspaceIndex.file(uri.toString())?.uri, uri.toString(), 'the fallback keeps the read');

			const target: IndexElement = {
				kind: 'container',
				path: '/fallback/target',
				file: uri.toString(),
				range: { start: 0, end: 1 }
			};
			const references = await service.referencesForAsync(target);
			assert.deepStrictEqual(
				references.map((reference) => reference.file),
				['file:///engine-ref.arxml'],
				'navigation goes through the engine'
			);
			assert.strictEqual((await service.definitionEntryAsync('/Pack/Def'))?.shortName, 'Def');
			assert.strictEqual(await service.definitionUsersAsync('/Pack/Def').then((users) => users.length), 1);
			assert.strictEqual((await service.resolveTargetAsync('/a/target')).ok, true);

			service.workspaceIndex.remove(uri.toString());
			engine.restart();
			await service.reindexFile(uri, false);
			await service.whenEngineIndexSynced();
			assert.ok(engine.replacements.length > 0, 'a process change replays the workspace');

			engine.fail = true;
			assert.deepStrictEqual(await service.referencesForAsync(target), [], 'the fallback answers when the engine fails');
			assert.strictEqual(await service.definitionEntryAsync('/Pack/Def'), undefined);
		} finally {
			service.dispose();
			fs.rmSync(uri.fsPath, { force: true });
		}
	});

	test('removing an indexed file removes it from the engine', async () => {
		const folder = vscode.workspace.workspaceFolders?.[0];
		assert.ok(folder, 'the test host has a workspace folder');
		const uri = vscode.Uri.file(path.join(folder!.uri.fsPath, 'b2b-removed.arxml'));
		fs.writeFileSync(uri.fsPath, '<AR-PACKAGES></AR-PACKAGES>');
		let file: FileIndex | undefined = fileOf(uri.toString());
		const engine = new FakeWorkspaceEngine();
		const service = new IndexService(async () => file, undefined, engine);

		try {
			await service.reindexFile(uri, false);
			await service.whenEngineIndexSynced();
			assert.deepStrictEqual(engine.loads, [uri.toString()]);

			file = undefined;
			fs.rmSync(uri.fsPath, { force: true });
			await service.reindexFile(uri, false);
			await service.whenEngineIndexSynced();
			assert.deepStrictEqual(engine.removals, [uri.toString()]);
			assert.strictEqual(service.workspaceIndex.file(uri.toString()), undefined);
		} finally {
			service.dispose();
			fs.rmSync(uri.fsPath, { force: true });
		}
	});

	test('bulk load batches once and the snapshot mirrors the engine', async () => {
		const engine = new FakeWorkspaceEngine();
		const workspace = new EngineWorkspace(engine, () => []);
		const files = await workspace.loadMany([
			{ uri: 'file:///a.arxml', text: '<a/>' },
			{ uri: 'file:///b.arxml', text: '<b/>' }
		]);
		assert.deepStrictEqual(files.map((file) => file.uri), ['file:///a.arxml', 'file:///b.arxml']);
		assert.strictEqual(engine.bulkLoads.length, 1);
		assert.deepStrictEqual(await workspace.snapshot(), files);
	});

	test('validation snapshots come from the engine, not the local index', async () => {
		const engine = new FakeWorkspaceEngine();
		const uri = 'file:///snapshot.arxml';
		const file = fileOf(uri);
		engine.snapshotFiles.push(file);
		const service = new IndexService(undefined, undefined, engine);
		service.workspaceIndex.replaceAll([file]);
		try {
			const snapshot = await service.snapshotAsync();
			assert.deepStrictEqual(
				snapshot.map((file) => file.uri),
				[uri],
				'the engine projection is the validation input'
			);
		} finally {
			service.dispose();
		}
	});

	test('engine rows carry the same definition annotation the host row builder did', async () => {
		const valuesPath = path.join(repoRoot, 'src', 'test', 'fixtures', 'index', 'values.arxml');
		const definitionsPath = path.join(repoRoot, 'src', 'test', 'fixtures', 'index', 'module-def.arxml');
		const valuesUri = vscode.Uri.file(valuesPath).toString();
		const files = [valuesPath, definitionsPath].map((fixture) =>
			buildFileIndex(vscode.Uri.file(fixture).toString(), fs.readFileSync(fixture, 'utf8'))
		);
		const binary = enginePath(repoRoot);
		const client = await EngineClient.start({ binary });
		const engine = createEngine(client, 'test');
		let docId: number | undefined;
		try {
			await engine.replaceWorkspace(files);
			docId = await engine.openDocument(valuesUri, () => fs.readFileSync(valuesPath, 'utf8'), {
				sort: 'all',
				sortExcept: []
			});
			const engineRows = await engine.documentRows(docId, { sort: 'all', sortExcept: [] });

			const index = new WorkspaceIndex();
			index.replaceAll(files);
			const localRows = buildRows(scanEcucValues(fs.readFileSync(valuesPath, 'utf8')), {
				sort: 'all',
				sortExcept: [],
				definitions: (ref) => resolveDefinition(index, ref),
				ambiguousDefinitions: (ref) => index.definitionCandidateCount(ref),
				referenceResolver: (target, dest) => {
					const resolution = index.resolveTarget(target, dest, valuesUri);
					return resolution.ok
						? { followable: true }
						: { followable: false, reason: resolution.reason };
				}
			}).rows;

			assert.strictEqual(engineRows.length, localRows.length);
			for (let i = 0; i < localRows.length; i++) {
				const engineRow = engineRows[i];
				const localRow = localRows[i];
				assert.deepStrictEqual(
					engineRow.definition,
					localRow.definition,
					`row ${i} definition metadata matches the TypeScript builder`
				);
				assert.strictEqual(engineRow.definitionCount, localRow.definitionCount);
				assert.strictEqual(engineRow.followable, localRow.followable);
			}
		} finally {
			if (docId !== undefined) {
				await engine.closeDocument(docId).catch(() => undefined);
			}
			client.dispose();
		}
	});

	async function assertDefinitionQueries(engine: CoreEngine): Promise<void> {
		const path$ = '/Synthetic/SampleModuleDef/Main/TimeoutSeconds';
		const entry = await engine.workspaceDefinitionEntry(path$);
		assert.strictEqual(entry?.kind, 'ECUC-INTEGER-PARAM-DEF');
		assert.strictEqual(entry?.shortName, 'TimeoutSeconds');
		const info = await engine.workspaceDefinition(path$);
		assert.strictEqual(info?.type, 'Integer');
		assert.strictEqual(await engine.workspaceDefinitionCandidateCount(path$), 1);
	}

	async function assertNavigationQueries(engine: CoreEngine): Promise<void> {
		const element = await engine.workspaceElement('/Synthetic/SampleModule');
		assert.strictEqual(element?.kind, 'module');
		assert.strictEqual(await engine.workspaceElement('/missing/element'), undefined);
		const resolution = await engine.resolveWorkspaceTarget('/Synthetic/SampleModule/Main/Sub');
		assert.strictEqual(resolution.ok, true);
		const sub = await engine.workspaceElement('/Synthetic/SampleModule/Main/Sub');
		const references = await engine.workspaceReferencesFor(sub!);
		assert.ok(
			references.some((reference) => reference.targetRawPath === '/Synthetic/SampleModule/Main/Sub'),
			'the engine index resolves the value reference back to its target'
		);
		const users = await engine.workspaceDefinitionUsers('/Synthetic/SampleModuleDef/Main/TimeoutSeconds');
		assert.ok(users.some((user) => user.kind === 'parameter'));
	}

	async function assertStatsAndRemoval(engine: CoreEngine, valuesPath: string): Promise<void> {
		const stats = await engine.workspaceStats();
		assert.strictEqual(stats.files, 2);
		const sub = await engine.workspaceElement('/Synthetic/SampleModule/Main/Sub');
		await engine.removeWorkspace(vscode.Uri.file(valuesPath).toString());
		const withoutValues = await engine.workspaceStats();
		assert.strictEqual(withoutValues.files, 1);
		assert.deepStrictEqual(await engine.workspaceReferencesFor(sub!), []);
	}

	test('the real engine answers the workspace and navigation ops the host sends', async () => {
		const binary = enginePath(repoRoot);
		assert.ok(
			fs.existsSync(binary),
			'the engine is required by the test/package build; run npm run engine:build'
		);
		const valuesPath = path.join(repoRoot, 'src', 'test', 'fixtures', 'index', 'values.arxml');
		const definitionsPath = path.join(repoRoot, 'src', 'test', 'fixtures', 'index', 'module-def.arxml');
		const files = [valuesPath, definitionsPath].map((fixture) =>
			buildFileIndex(vscode.Uri.file(fixture).toString(), fs.readFileSync(fixture, 'utf8'))
		);
		const client = await EngineClient.start({ binary, root: repoRoot });
		const engine = createEngine(client, 'test');

		try {
			await engine.replaceWorkspace(files);
			await assertDefinitionQueries(engine);
			await assertNavigationQueries(engine);
			await assertStatsAndRemoval(engine, valuesPath);
		} finally {
			engine.dispose();
			client.dispose();
		}
	});
});
