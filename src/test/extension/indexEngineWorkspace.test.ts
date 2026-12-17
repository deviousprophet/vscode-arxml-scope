/**
 * The host client for the engine workspace: batching, replay after a process
 * restart, and the failure path. The engine owns the index; this suite checks
 * only the host-side queue and the reload contract.
 */
import * as assert from 'assert';
import type { ChildProcessWithoutNullStreams } from 'child_process';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PassThrough } from 'stream';
import * as vscode from 'vscode';

import type {
	DefinitionInfo,
	FileIndex,
	IndexDefinition,
	IndexElement,
	IndexReference,
	IndexStats
} from '../../core/index/indexModel';
import type { ElementResolution } from '../../core/index/workspaceView';
import type { EngineProcessState } from '../../host/engine/engineHealth';
import { EngineWorkspace, type WorkspaceEngine } from '../../host/engine/engineWorkspace';
import { createEngine } from '../../host/engine/coreEngine';
import { EngineClient, EXPECTED_PROTOCOL } from '../../host/engine/engineClient';
import { enginePath } from '../../host/engine/engineLoader';
import { IndexService } from '../../host/indexService';
import { fixtureText } from '../core/modelTestUtils';

const ROOT = path.resolve(__dirname, '..', '..', '..');

function fileOf(uri: string, label = 'File'): FileIndex {
	return {
		uri,
		packages: [`/${label}`],
		elements: [
			{ kind: 'container', path: `/${label}/C`, shortName: 'C', file: uri, range: { start: 0, end: 1 } }
		],
		references: [],
		definitions: [],
		lineStarts: [0]
	};
}

class FakeWorkspaceEngine implements WorkspaceEngine {
	public readonly files = new Map<string, FileIndex>();
	public readonly loads: string[] = [];
	public readonly upserts: FileIndex[][] = [];
	public failed = false;
	public rejectNext = false;
	private readonly listeners = new Set<(change: { state: EngineProcessState }) => void>();

	public async loadWorkspace(uri: string, _text: string): Promise<FileIndex> {
		this.failIfAsked();
		const file = fileOf(uri, 'Loaded');
		this.files.set(uri, file);
		this.loads.push(uri);
		return file;
	}

	public async parseWorkspaceFile(uri: string, _text: string): Promise<FileIndex> {
		this.failIfAsked();
		return fileOf(uri, 'Parsed');
	}

	public async loadWorkspaceMany(
		files: readonly { uri: string; text: string }[],
		reset: boolean
	): Promise<FileIndex[]> {
		this.failIfAsked();
		if (reset) {
			this.files.clear();
		}
		const loaded = files.map((entry) => {
			const file = fileOf(entry.uri, 'Loaded');
			this.files.set(entry.uri, file);
			this.loads.push(entry.uri);
			return file;
		});
		return loaded;
	}

	public async workspaceSnapshot(): Promise<FileIndex[]> {
		this.failIfAsked();
		return [...this.files.values()];
	}

	public async removeWorkspace(uri: string): Promise<void> {
		this.failIfAsked();
		this.files.delete(uri);
	}

	public async upsertWorkspace(files: readonly FileIndex[]): Promise<void> {
		this.failIfAsked();
		this.upserts.push([...files]);
		for (const file of files) {
			this.files.set(file.uri, file);
		}
	}

	public async resolveWorkspaceTarget(path$: string): Promise<ElementResolution> {
		this.failIfAsked();
		const element = [...this.files.values()]
			.flatMap((file) => file.elements)
			.find((candidate) => candidate.path === path$);
		return element === undefined
			? { ok: false, reason: 'absent', path: path$ }
			: { ok: true, element, copies: [element] };
	}

	public async workspaceReferencesFor(): Promise<IndexReference[]> {
		this.failIfAsked();
		return [];
	}

	public async workspaceDefinition(definitionRef: string): Promise<DefinitionInfo | undefined> {
		this.failIfAsked();
		return { kind: 'ECUC-INTEGER-PARAM-DEF', type: 'Integer', file: 'file:///defs.arxml', fileName: 'defs.arxml' };
	}

	public async workspaceDefinitionEntry(rawPath: string): Promise<IndexDefinition | undefined> {
		this.failIfAsked();
		return { path: rawPath, kind: 'ECUC-INTEGER-PARAM-DEF', shortName: 'TimeoutSeconds', file: 'file:///defs.arxml', range: { start: 0, end: 1 } };
	}

	public async workspaceDefinitionCandidateCount(): Promise<number> {
		this.failIfAsked();
		return 1;
	}

	public async workspaceDefinitionUsers(): Promise<Array<IndexElement | IndexReference>> {
		this.failIfAsked();
		return [];
	}

	public onDidChangeState(listener: (change: { state: EngineProcessState }) => void): { dispose(): void } {
		this.listeners.add(listener);
		return { dispose: () => this.listeners.delete(listener) };
	}

	/** Simulates a fresh process: the workspace is empty and the host is told. */
	public restart(): void {
		this.files.clear();
		for (const listener of this.listeners) {
			listener({ state: 'running' });
		}
	}

	private failIfAsked(): void {
		if (this.rejectNext) {
			this.rejectNext = false;
			throw new Error('engine failed');
		}
		if (this.failed) {
			throw new Error('engine failed');
		}
	}
}

suite('engine workspace (extension)', () => {
	test('bulk loads batch by size and reset only the first batch', async () => {
		const engine = new FakeWorkspaceEngine();
		const reloaded: string[] = [];
		const workspace = new EngineWorkspace(engine, async (uris) => {
			reloaded.push(...uris);
			return uris.map((uri) => ({ uri, text: '<AUTOSAR/>' }));
		});
		const large = 'x'.repeat(3 * 1024 * 1024);
		const files = [
			{ uri: 'file:///a.arxml', text: large },
			{ uri: 'file:///b.arxml', text: large },
			{ uri: 'file:///c.arxml', text: 'small' }
		];
		const loaded = await workspace.loadMany(files);
		assert.strictEqual(loaded.length, 3);
		assert.deepStrictEqual([...engine.files.keys()], ['file:///a.arxml', 'file:///b.arxml', 'file:///c.arxml']);
		assert.deepStrictEqual(engine.loads, ['file:///a.arxml', 'file:///b.arxml', 'file:///c.arxml']);
		assert.deepStrictEqual(reloaded, [], 'no replay without a restart');
	});

	test('an empty loadMany clears the workspace', async () => {
		const engine = new FakeWorkspaceEngine();
		const workspace = new EngineWorkspace(engine, async () => []);
		await workspace.load('file:///a.arxml', '<AUTOSAR/>');
		assert.strictEqual(engine.files.size, 1);
		await workspace.loadMany([]);
		assert.strictEqual(engine.files.size, 0);
	});

	test('a process change replays the indexed URIs as texts', async () => {
		const engine = new FakeWorkspaceEngine();
		const texts = new Map([
			['file:///a.arxml', '<AUTOSAR/>'],
			['file:///b.arxml', '<AUTOSAR/>']
		]);
		const reloaded: string[] = [];
		const workspace = new EngineWorkspace(engine, async (uris) => {
			reloaded.push(...uris);
			return uris.map((uri) => ({ uri, text: texts.get(uri) ?? '' }));
		});
		await workspace.loadMany([
			{ uri: 'file:///a.arxml', text: '<AUTOSAR/>' },
			{ uri: 'file:///b.arxml', text: '<AUTOSAR/>' }
		]);
		engine.restart();
		assert.strictEqual(engine.files.size, 0);

		const snapshot = await workspace.snapshot();
		assert.deepStrictEqual(reloaded, ['file:///a.arxml', 'file:///b.arxml'], 'the URIs drive the reload');
		assert.deepStrictEqual(
			snapshot.map((file) => file.uri),
			['file:///a.arxml', 'file:///b.arxml'],
			'the restarted engine serves the replayed files'
		);
	});

	test('REC-19 restored projections replay through upsert without reading text', async () => {
		const engine = new FakeWorkspaceEngine();
		const reloaded: string[] = [];
		const workspace = new EngineWorkspace(engine, async (uris) => {
			reloaded.push(...uris);
			return uris.map((uri) => ({ uri, text: '<AUTOSAR/>' }));
		});
		const cached = fileOf('file:///cached.arxml', 'Cached');
		await workspace.upsert([cached]);
		assert.strictEqual(engine.upserts.length, 1);
		assert.strictEqual(engine.loads.length, 0, 'restore does not parse text');
		engine.restart();
		assert.strictEqual(engine.files.size, 0);

		const snapshot = await workspace.snapshot();
		assert.deepStrictEqual(reloaded, [], 'restored uris are not reloaded as text');
		assert.deepStrictEqual(engine.upserts[1], [cached], 'replay re-upserts the projection');
		assert.deepStrictEqual(snapshot.map((file) => file.uri), ['file:///cached.arxml']);
	});

	test('a reload drops URIs whose text is no longer readable', async () => {
		const engine = new FakeWorkspaceEngine();
		const workspace = new EngineWorkspace(engine, async (uris) =>
			uris.filter((uri) => uri.endsWith('a.arxml')).map((uri) => ({ uri, text: '<AUTOSAR/>' }))
		);
		await workspace.loadMany([
			{ uri: 'file:///a.arxml', text: '<AUTOSAR/>' },
			{ uri: 'file:///b.arxml', text: '<AUTOSAR/>' }
		]);
		engine.restart();
		const snapshot = await workspace.snapshot();
		assert.deepStrictEqual(snapshot.map((file) => file.uri), ['file:///a.arxml']);
	});

	test('a failed call retries once after the replay', async () => {
		const engine = new FakeWorkspaceEngine();
		const workspace = new EngineWorkspace(engine, async (uris) =>
			uris.map((uri) => ({ uri, text: '<AUTOSAR/>' }))
		);
		await workspace.load('file:///a.arxml', '<AUTOSAR/>');
		engine.restart();
		engine.rejectNext = true;
		const snapshot = await workspace.snapshot();
		assert.deepStrictEqual(snapshot.map((file) => file.uri), ['file:///a.arxml']);
	});

	test('a persistent engine failure rejects instead of answering', async () => {
		const engine = new FakeWorkspaceEngine();
		engine.failed = true;
		const workspace = new EngineWorkspace(engine, async () => []);
		await assert.rejects(() => workspace.snapshot(), /engine failed/);
	});
});

suite('engine workspace files (extension)', function () {
	this.timeout(30000);

	test('the real engine loads texts and answers definition and stats queries', async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arxml-engine-ws-'));
		const values = path.join(dir, 'values.arxml');
		const defs = path.join(dir, 'module-def.arxml');
		fs.writeFileSync(values, fixtureText('index/values.arxml'));
		fs.writeFileSync(defs, fixtureText('index/module-def.arxml'));
		const client = await EngineClient.start({ binary: enginePath(ROOT), root: dir });
		const engine = createEngine(client, 'test');
		const texts = new Map([
			[`file:///${values.replaceAll('\\', '/')}`, fs.readFileSync(values, 'utf8')],
			[`file:///${defs.replaceAll('\\', '/')}`, fs.readFileSync(defs, 'utf8')]
		]);
		const workspace = new EngineWorkspace(engine, async (uris) =>
			uris.map((uri) => ({ uri, text: texts.get(uri) ?? '' }))
		);
		try {
			const loaded = await workspace.loadMany([...texts].map(([uri, text]) => ({ uri, text })));
			assert.strictEqual(loaded.length, 2);
			const snapshot = await workspace.snapshot();
			assert.strictEqual(snapshot.length, 2);
			const stats = await engine.workspaceStats();
			assert.strictEqual(stats.files, 2);
			assert.ok(stats.definitions > 0, 'the definitions file contributes');
			const definition = await workspace.definition('/Synthetic/SampleModuleDef/Main/TimeoutSeconds');
			assert.ok(definition !== undefined);
			assert.strictEqual(definition!.type, 'Integer');
			assert.ok((await workspace.definitionCandidateCount('/Synthetic/SampleModuleDef/Main/TimeoutSeconds')) === 1);
			const users = await workspace.definitionUsers('/Synthetic/SampleModuleDef/Main/TimeoutSeconds');
			assert.ok(Array.isArray(users));
			const target = await workspace.resolveTarget('/Synthetic/SampleModule/Main');
			assert.strictEqual(target.ok, true, 'the module container resolves');
			await workspace.remove(`file:///${values.replaceAll('\\', '/')}`);
			assert.strictEqual((await workspace.snapshot()).length, 1);
		} finally {
			client.dispose();
			fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
		}
	});

	test('the engine text family answers every command shape', async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arxml-engine-text-'));
		const client = await EngineClient.start({ binary: enginePath(ROOT), root: dir });
		const engine = createEngine(client, 'test');
		const text = fixtureText('index/values.arxml');
		const uri = 'file:///values/values.arxml';
		const offset = text.indexOf('>', text.indexOf('DEFINITION-REF')) + 1;
		try {
			await engine.loadWorkspace('file:///defs/module-def.arxml', fixtureText('index/module-def.arxml'));
			const opened = await engine.openText(uri, 1, text);
			assert.deepStrictEqual(opened, { version: 1, ecuc: true });
			const symbols = await engine.textSymbols(uri, 1);
			assert.ok(symbols !== null && symbols.length > 0, 'the values fixture has symbols');
			const answer = await engine.textToken(uri, 1, offset);
			assert.ok(answer.token !== null, 'the first definition ref is a token');
			assert.strictEqual(answer.token!.kind, 'definition');
			const links = await engine.textLinks(uri, 1);
			assert.ok(links.length > 0, 'definitions produce links');
			assert.ok(links.every((link) => link.tooltip.length > 0 && link.target.file.length > 0));
			const hover = await engine.textHover(uri, 1, offset);
			assert.ok(hover !== null && hover.markdown.length > 0);
			await engine.closeText(uri);
			await assert.rejects(() => engine.textSymbols(uri, 1), /not open/);
			await engine.openText('file:///defs/plain.arxml', 1, '<AUTOSAR/>');
			assert.strictEqual(await engine.textSymbols('file:///defs/plain.arxml', 1), null);
		} finally {
			client.dispose();
			fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
		}
	});

	test('IndexService stops answering while the engine is down and recovers after restart', async () => {
		const folder = vscode.workspace.workspaceFolders?.[0];
		assert.ok(folder, 'the test host has a workspace folder');
		const dir = fs.mkdtempSync(path.join(folder!.uri.fsPath, 'arxml-index-recover-'));
		const file = path.join(dir, 'values.arxml');
		fs.writeFileSync(file, fixtureText('index/values.arxml'));
		const client = await EngineClient.start({ binary: enginePath(ROOT), root: dir });
		const engine = createEngine(client, 'test');
		const service = new IndexService(engine);
		const uri = vscode.Uri.file(file).toString();
		try {
			await service.reindexFile(vscode.Uri.file(file));
			assert.ok((await service.snapshotAsync()).some((entry) => entry.uri === uri));

			const workspace = (
				service as unknown as {
					engineWorkspace: {
						load(uri: string, text: string): Promise<FileIndex>;
						parse(uri: string, text: string): Promise<FileIndex>;
					};
				}
			).engineWorkspace;
			const realParse = workspace.parse.bind(workspace);
			const realLoad = workspace.load.bind(workspace);
			const fail = async () => {
				throw new Error('engine restarting');
			};
			workspace.parse = fail;
			workspace.load = fail;
			await assert.rejects(() => service.fileIndexAsync(vscode.Uri.file(file), '<AUTOSAR/>'), /engine restarting/);
			await service.reindexFile(vscode.Uri.file(file));
			assert.strictEqual(service.size, 0, 'a failed engine read does not invent a local answer');

			workspace.parse = realParse;
			workspace.load = realLoad;
			await service.reindexFile(vscode.Uri.file(file));
			assert.strictEqual(service.size, 1, 'the service recovers once the engine answers again');
		} finally {
			service.dispose();
			client.dispose();
			fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
		}
	});

	test('REC-20 queued demand index work and doc.open frames precede the background backlog', async () => {
		interface ScriptedHeader {
			id: number;
			op: string;
		}
		const stdin = new PassThrough();
		const stdout = new PassThrough();
		const stderr = new PassThrough();
		const write = (header: Record<string, unknown>, bodyText = ''): void => {
			const headerBytes = Buffer.from(JSON.stringify(header), 'utf8');
			const body = Buffer.from(bodyText, 'utf8');
			const prefix = Buffer.alloc(6);
			prefix.writeUInt32LE(2 + headerBytes.length + body.length, 0);
			prefix.writeUInt16LE(headerBytes.length, 4);
			stdout.write(Buffer.concat([prefix, headerBytes, body]));
		};
		const frames: Array<{ op: string; body: string }> = [];
		let buffer = Buffer.alloc(0);
		stdin.on('data', (chunk: Buffer) => {
			buffer = Buffer.concat([buffer, chunk]);
			for (;;) {
				if (buffer.length < 6) {return;}
				const length = buffer.readUInt32LE(0);
				if (buffer.length < 4 + length) {return;}
				const headerLength = buffer.readUInt16LE(4);
				const header = JSON.parse(buffer.subarray(6, 6 + headerLength).toString('utf8')) as ScriptedHeader;
				const body = buffer.subarray(6 + headerLength, 4 + length).toString('utf8');
				buffer = buffer.subarray(4 + length);
				if (header.op === 'hello') {
					write({ id: header.id, ok: true, protocol: EXPECTED_PROTOCOL, engine: 'fake' });
					continue;
				}
				frames.push({ op: header.op, body });
				setTimeout(() => write({ id: header.id, ok: true }), 4);
			}
		});
		const child = Object.assign(new EventEmitter(), {
			stdin,
			stdout,
			stderr,
			pid: 1,
			connected: false,
			kill() {
				return true;
			}
		}) as unknown as ChildProcessWithoutNullStreams;
		const client = await EngineClient.start({
			binary: process.execPath,
			root: ROOT,
			spawnProcess: () => child
		});
		try {
			const requests: Array<Promise<unknown>> = [];
			for (let index = 0; index < 50; index++) {
				requests.push(
					client.request(
						'index.loadMany',
						{},
						JSON.stringify([{ uri: `file:///bg-${index}.arxml`, text: 'x' }]),
						10_000,
						'background'
					)
				);
			}
			requests.push(
				client.request(
					'index.loadMany',
					{},
					JSON.stringify([{ uri: 'file:///demand.arxml', text: 'x' }]),
					10_000,
					'demand'
				)
			);
			requests.push(client.request('doc.open', { uri: 'file:///demand.arxml' }, 'x', 10_000));
			await Promise.all(requests);
			const backgroundPositions = frames
				.map((frame, position) => ({
					position,
					isBackground: frame.op === 'index.loadMany' && frame.body.includes('bg-')
				}))
				.filter((entry) => entry.isBackground)
				.map((entry) => entry.position);
			const demandPosition = frames.findIndex(
				(frame) => frame.op === 'index.loadMany' && frame.body.includes('demand.arxml')
			);
			const docPosition = frames.findIndex((frame) => frame.op === 'doc.open');
			assert.strictEqual(backgroundPositions.length, 50, 'all 50 background frames were written');
			assert.ok(demandPosition >= 0 && docPosition >= 0, 'demand and doc.open frames were written');
			const threshold = Math.ceil(backgroundPositions.length * 0.9);
			assert.ok(
				backgroundPositions.filter((position) => position > demandPosition).length >= threshold,
				`demand frame precedes >=90% of background frames; order=${frames.map((frame) => frame.op).join(',')}`
			);
			assert.ok(
				backgroundPositions.filter((position) => position > docPosition).length >= threshold,
				'doc.open frame precedes >=90% of background frames'
			);
			assert.ok(
				backgroundPositions.filter((position) => position < demandPosition).length <= 1,
				'at most one in-flight 4 MiB batch frame precedes demand'
			);
		} finally {
			client.dispose();
		}
	});
});
