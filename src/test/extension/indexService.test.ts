/**
 * Index service behaviour at the extension boundary: rebuild races, the stable
 * save mark, and open-document text. The engine owns parsing; the service owns
 * the queue and the change bookkeeping.
 */
import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

import { createEngine } from '../../host/engine/coreEngine';
import type { CoreEngine } from '../../host/engine/coreEngine';
import type { FileIndex } from '../../core/index/indexModel';
import { EngineClient } from '../../host/engine/engineClient';
import { enginePath } from '../../host/engine/engineLoader';
import {
	DEMAND_MAX_FILES,
	IndexService,
	WINDOW_BYTES,
	type IndexServiceOptions
} from '../../host/indexService';
import { sleep } from './testUtils';

const ROOT = path.resolve(__dirname, '..', '..', '..');

function workspaceRoot(): string {
	const folder = vscode.workspace.workspaceFolders?.[0];
	assert.ok(folder, 'the test host has a workspace folder');
	return folder!.uri.fsPath;
}

interface ServiceHandle {
	service: IndexService;
	engine: CoreEngine;
	client: EngineClient;
	dispose(): void;
}

async function startService(options: IndexServiceOptions = {}): Promise<ServiceHandle> {
	const client = await EngineClient.start({ binary: enginePath(ROOT), root: workspaceRoot() });
	const engine = createEngine(client, 'test');
	const service = new IndexService(engine, options);
	return {
		service,
		engine,
		client,
		dispose() {
			service.dispose();
			client.dispose();
		}
	};
}

function module(label: string): string {
	return `<AUTOSAR><AR-PACKAGES><AR-PACKAGE><SHORT-NAME>Race</SHORT-NAME><ELEMENTS><ECUC-MODULE-CONFIGURATION-VALUES><SHORT-NAME>${label}</SHORT-NAME></ECUC-MODULE-CONFIGURATION-VALUES></ELEMENTS></AR-PACKAGE></AR-PACKAGES></AUTOSAR>`;
}

function engineWorkspace(service: IndexService): {
	load(uri: string, text: string): Promise<unknown>;
} {
	return (service as unknown as { engineWorkspace: { load(uri: string, text: string): Promise<unknown> } })
		.engineWorkspace;
}

/** Counts engine loads so a skipped watcher fire is observable. */
function countLoads(service: IndexService): { reads(): number } {
	const workspace = engineWorkspace(service);
	const real = workspace.load.bind(workspace);
	let calls = 0;
	workspace.load = async (uri, text) => {
		calls++;
		return real(uri, text);
	};
	return { reads: () => calls };
}

/** Counts text reads and workspace load-many calls per URI across a rebuild. */
function countTextReads(service: IndexService): {
	reads(): number;
	byUri(): ReadonlyMap<string, number>;
} {
	const internals = service as unknown as {
		readText(uri: vscode.Uri, maxBytes: number): Promise<string>;
	};
	const real = internals.readText.bind(service);
	let calls = 0;
	const uris = new Map<string, number>();
	internals.readText = async (uri, maxBytes) => {
		calls++;
		uris.set(uri.toString(), (uris.get(uri.toString()) ?? 0) + 1);
		return real(uri, maxBytes);
	};
	return { reads: () => calls, byUri: () => uris };
}

/** Records the reset argument, priority and file count of each load-many batch. */
function countLoadMany(service: IndexService): {
	calls: Array<{ files: number; reset: boolean; priority?: string; uris: string[] }>;
} {
	const workspace = engineWorkspace(service) as unknown as {
		loadMany(
			files: readonly { uri: string; text: string }[],
			reset?: boolean,
			priority?: string
		): Promise<FileIndex[]>;
	};
	const real = workspace.loadMany.bind(workspace);
	const calls: Array<{ files: number; reset: boolean; priority?: string; uris: string[] }> = [];
	workspace.loadMany = async (files, reset, priority) => {
		calls.push({
			files: files.length,
			reset: reset !== false,
			priority,
			uris: files.map((file) => file.uri)
		});
		return real(files, reset, priority);
	};
	return { calls };
}

function normalized(files: readonly FileIndex[]): FileIndex[] {
	return [...files].sort((left, right) => left.uri.localeCompare(right.uri));
}

function tempCache(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), 'arxml-index-cache-'));
}

suite('index service rebuild race (extension)', function () {
	this.timeout(20000);

	test('a read that started before a rebuild cannot overwrite the snapshot', async () => {
		const uri = vscode.Uri.file(path.join(workspaceRoot(), `index-race-${Date.now()}.arxml`));
		fs.writeFileSync(uri.fsPath, module('OLD'));
		const handle = await startService();
		const workspace = engineWorkspace(handle.service);
		const real = workspace.load.bind(workspace);
		let release: (() => void) | undefined;
		let calls = 0;
		workspace.load = async (target, text) => {
			if (calls++ === 0) {
				await new Promise<void>((resolve) => {
					release = resolve;
				});
			}
			return real(target, text);
		};
		try {
			const first = handle.service.reindexFile(uri, false);
			while (release === undefined) {
				await sleep(10);
			}
			fs.writeFileSync(uri.fsPath, module('NEW'));
			await handle.service.rebuild();
			release();
			await first;
			await handle.service.whenEngineIndexSynced();
			const deadline = Date.now() + 5000;
			let elements = (await handle.service.snapshotAsync()).flatMap((file) => file.elements);
			while (Date.now() < deadline && !elements.some((element) => element.path === '/Race/NEW')) {
				await sleep(20);
				elements = (await handle.service.snapshotAsync()).flatMap((file) => file.elements);
			}
			assert.strictEqual(
				elements.some((element) => element.path === '/Race/OLD'),
				false,
				'the stale read is discarded'
			);
			assert.strictEqual(
				elements.some((element) => element.path === '/Race/NEW'),
				true,
				'the rebuild snapshot is served'
			);
		} finally {
			handle.dispose();
			fs.rmSync(uri.fsPath, { force: true, maxRetries: 10, retryDelay: 50 });
		}
	});

	test('a stable save skips exactly one watcher reindex', async () => {
		const uri = vscode.Uri.file(path.join(workspaceRoot(), `index-stable-${Date.now()}.arxml`));
		fs.writeFileSync(uri.fsPath, module('STABLE'));
		const handle = await startService();
		const loads = countLoads(handle.service);
		const schedule = (target: vscode.Uri): void =>
			(handle.service as unknown as { schedule(uri: vscode.Uri): void }).schedule(target);
		try {
			await handle.service.reindexFile(uri, false);
			const before = loads.reads();
			handle.service.markProjectionStable(uri);
			schedule(uri);
			await sleep(350);
			assert.strictEqual(loads.reads(), before, 'the marked save must not re-read the file');
			schedule(uri);
			await sleep(350);
			assert.strictEqual(loads.reads(), before + 1, 'the mark is one-shot');
		} finally {
			handle.dispose();
			fs.rmSync(uri.fsPath, { force: true, maxRetries: 10, retryDelay: 50 });
		}
	});

	test('an unindexed file ignores the stable mark', async () => {
		const uri = vscode.Uri.file(path.join(workspaceRoot(), `index-unstable-${Date.now()}.arxml`));
		fs.writeFileSync(uri.fsPath, module('UNSTABLE'));
		const handle = await startService();
		const loads = countLoads(handle.service);
		const schedule = (target: vscode.Uri): void =>
			(handle.service as unknown as { schedule(uri: vscode.Uri): void }).schedule(target);
		try {
			handle.service.markProjectionStable(uri);
			schedule(uri);
			await sleep(350);
			assert.strictEqual(loads.reads(), 1, 'an unknown file must still be indexed');
		} finally {
			handle.dispose();
			fs.rmSync(uri.fsPath, { force: true, maxRetries: 10, retryDelay: 50 });
		}
	});

	test('unsaved editor text wins over the saved copy', async () => {
		const uri = vscode.Uri.file(path.join(workspaceRoot(), `index-projection-${Date.now()}.arxml`));
		fs.writeFileSync(uri.fsPath, module('DISK'));
		const handle = await startService();
		const document = await vscode.workspace.openTextDocument(uri);
		const editor = await vscode.window.showTextDocument(document);
		try {
			const offset = document.getText().indexOf('DISK');
			const range = new vscode.Range(document.positionAt(offset), document.positionAt(offset + 4));
			await editor.edit((builder) => {
				builder.replace(range, 'BUFFER');
			});
			assert.ok(document.isDirty, 'the buffer is unsaved');
			await handle.service.reindexFile(uri, false);
			const buffered = (await handle.service.snapshotAsync()).flatMap((file) => file.elements);
			assert.ok(
				buffered.some((element) => element.path === '/Race/BUFFER'),
				'the open buffer is indexed'
			);
			assert.strictEqual(
				buffered.some((element) => element.path === '/Race/DISK'),
				false,
				'the stale disk text is not indexed'
			);

			await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
			await sleep(100);
			await handle.service.reindexFile(uri, false);
			const saved = (await handle.service.snapshotAsync()).flatMap((file) => file.elements);
			assert.ok(saved.some((element) => element.path === '/Race/DISK'), 'closing restores the saved text');
		} finally {
			handle.dispose();
			fs.rmSync(uri.fsPath, { force: true, maxRetries: 10, retryDelay: 50 });
		}
	});

	test('an engine failure is reported, never answered from disk', async () => {
		const uri = vscode.Uri.file(path.join(workspaceRoot(), `index-engine-fail-${Date.now()}.arxml`));
		fs.writeFileSync(uri.fsPath, module('DISK'));
		const handle = await startService();
		const workspace = engineWorkspace(handle.service);
		const real = workspace.load.bind(workspace);
		workspace.load = async () => {
			throw new Error('engine gone');
		};
		try {
			await handle.service.reindexFile(uri, false);
			assert.strictEqual(handle.service.size, 0, 'no local contribution is invented');
			const snapshots = handle.service as unknown as {
				engineWorkspace: { snapshot(): Promise<FileIndex[]> };
			};
			workspace.load = real;
			snapshots.engineWorkspace.snapshot = async () => {
				throw new Error('engine gone');
			};
			await assert.rejects(
				() => handle.service.snapshotAsync(),
				/engine gone/,
				'the snapshot surfaces the engine failure'
			);
		} finally {
			handle.dispose();
			fs.rmSync(uri.fsPath, { force: true, maxRetries: 10, retryDelay: 50 });
		}
	});

	test('REC-21 a key that arrives mid-build is read once during drain', async () => {
		const uri = vscode.Uri.file(path.join(workspaceRoot(), `index-drain-${Date.now()}.arxml`));
		fs.writeFileSync(uri.fsPath, module('OLD'));
		const handle = await startService();
		await handle.service.whenEngineIndexSynced();
		const workspace = engineWorkspace(handle.service);
		const realLoad = workspace.load.bind(workspace);
		const internals = handle.service as unknown as { dirtyDuringBuild: Set<string> };
		const realMany = handle.engine.loadWorkspaceMany.bind(handle.engine);
		handle.engine.loadWorkspaceMany = async (files, reset) => {
			if (reset) {
				internals.dirtyDuringBuild.add(uri.toString());
			}
			return realMany(files, reset);
		};
		let releaseOld: (() => void) | undefined;
		let releaseDrain: (() => void) | undefined;
		let drainStarted: (() => void) | undefined;
		const drainReady = new Promise<void>((resolve) => {
			drainStarted = resolve;
		});
		let calls = 0;
		workspace.load = async (target, text) => {
			const call = calls++;
			if (call === 0) {
				await new Promise<void>((resolve) => {
					releaseOld = resolve;
				});
			} else if (call === 1) {
				drainStarted?.();
				await new Promise<void>((resolve) => {
					releaseDrain = resolve;
				});
			}
			return realLoad(target, text);
		};
		try {
			const preRead = handle.service.reindexFile(uri, false);
			while (releaseOld === undefined) {
				await sleep(10);
			}
			fs.writeFileSync(uri.fsPath, module('NEW'));
			const rebuilding = handle.service.rebuild();
			await drainReady;
			releaseOld();
			await sleep(30);
			releaseDrain?.();
			await rebuilding;
			await handle.service.whenEngineIndexSynced();
			await preRead;
			await sleep(30);
			assert.strictEqual(calls, 2, 'one pre-build read and one drained read');
			const elements = (await handle.service.snapshotAsync()).flatMap((file) => file.elements);
			assert.ok(elements.some((element) => element.path === '/Race/NEW'));
		} finally {
			handle.dispose();
			fs.rmSync(uri.fsPath, { force: true, maxRetries: 10, retryDelay: 50 });
		}
	});

	test('REC-22 editing one file of many re-reads only that file and matches a clean build', async () => {
		const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
		const first = path.join(workspaceRoot(), `index-incremental-a-${suffix}.arxml`);
		const secondPath = path.join(workspaceRoot(), `index-incremental-b-${suffix}.arxml`);
		const cacheDir = tempCache();
		const handle = await startService({
			cacheDir,
			cacheKey: `incremental-${suffix}`,
			windowBytes: 1
		});
		let clean: ServiceHandle | undefined;
		try {
			fs.writeFileSync(first, module('IncrementalA'));
			fs.writeFileSync(secondPath, module('IncrementalB'));
			await handle.service.rebuild();
			const cachedUri = vscode.Uri.file(first).toString();
			const before = (await handle.service.snapshotAsync()).find((file) => file.uri === cachedUri);
			assert.ok(before, 'the first build indexed the file');

			const reads = countTextReads(handle.service);
			const loads = countLoadMany(handle.service);
			fs.writeFileSync(first, module('IncrementalChangedLonger'));
			await handle.service.rebuild();
			assert.strictEqual(reads.reads(), 1, 'only the changed file is read');
			assert.strictEqual(reads.byUri().get(cachedUri), 1);
			assert.strictEqual(
				loads.calls.reduce((total, call) => total + call.files, 0),
				1,
				'only the changed file is loaded into the engine'
			);

			clean = await startService({ windowBytes: 1 });
			await clean.service.rebuild();
			const dirtySnapshot = normalized(await handle.service.snapshotAsync());
			const cleanSnapshot = normalized(await clean.service.snapshotAsync());
			const dirtyFile = dirtySnapshot.find((file) => file.uri === cachedUri);
			const cleanFile = cleanSnapshot.find((file) => file.uri === cachedUri);
			assert.ok(dirtyFile && cleanFile);
			assert.deepStrictEqual(dirtyFile, cleanFile, 'incremental and clean answers agree');
			assert.deepStrictEqual(handle.service.stats(), clean.service.stats());
		} finally {
			clean?.dispose();
			handle.dispose();
			fs.rmSync(first, { force: true, maxRetries: 10, retryDelay: 50 });
			fs.rmSync(secondPath, { force: true, maxRetries: 10, retryDelay: 50 });
			fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
		}
	});

	test('REC-23 windowed load covers every window and resets only the first', async () => {
		assert.strictEqual(WINDOW_BYTES, 32 * 1024 * 1024);
		const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
		const paths = [1, 2, 3].map((n) =>
			path.join(workspaceRoot(), `index-window-${n}-${suffix}.arxml`)
		);
		const handle = await startService({ windowBytes: 1 });
		try {
			paths.forEach((file, index) => fs.writeFileSync(file, module(`Window${index}`)));
			const loads = countLoadMany(handle.service);
			await handle.service.rebuild();
			const uris = new Set(paths.map((file) => vscode.Uri.file(file).toString()));
			const snapshot = await handle.service.snapshotAsync();
			const indexed = new Set(snapshot.map((file) => file.uri));
			for (const uri of uris) {
				assert.ok(indexed.has(uri), `the union includes ${uri}`);
			}
			assert.ok(loads.calls.length >= 2, 'the build ran more than one window');
			assert.strictEqual(
				loads.calls.filter((call) => call.reset).length,
				1,
				'only the first window resets the engine workspace'
			);
			assert.ok(loads.calls[0].reset, 'the first window resets');
		} finally {
			handle.dispose();
			for (const file of paths) {
				fs.rmSync(file, { force: true, maxRetries: 10, retryDelay: 50 });
			}
		}
	});

	test('REC-24 a superseding build resumes without rereading completed windows', async () => {
		const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
		const paths = [1, 2, 3].map((n) =>
			path.join(workspaceRoot(), `index-cancel-${n}-${suffix}.arxml`)
		);
		const handle = await startService({ windowBytes: 1 });
		try {
			paths.forEach((file, index) => fs.writeFileSync(file, module(`Cancel${index}`)));
			const firstUri = vscode.Uri.file(paths[0]).toString();
			const reads = countTextReads(handle.service);
			const workspace = engineWorkspace(handle.service) as unknown as {
				loadMany(
					files: readonly { uri: string; text: string }[],
					reset?: boolean
				): Promise<FileIndex[]>;
			};
			const realMany = workspace.loadMany.bind(workspace);
			let triggered = false;
			let incompletePublished = false;
			const internals = handle.service as unknown as {
				publish(): void;
			};
			const realPublish = internals.publish.bind(handle.service);
			internals.publish = () => {
				if (handle.service.lastIncomplete) {
					incompletePublished = true;
				}
				realPublish();
			};
			workspace.loadMany = async (files, reset) => {
				const loaded = await realMany(files, reset);
				if (!triggered && files.some((file) => file.uri === firstUri)) {
					triggered = true;
					void handle.service.rebuild();
				}
				return loaded;
			};
			await handle.service.rebuild();
			assert.ok(triggered, 'the older build was superseded between windows');
			assert.ok(incompletePublished, 'the cancelled build published incomplete');
			assert.strictEqual(reads.byUri().get(firstUri), 1, 'window 1 was not reread');
			const indexed = new Set((await handle.service.snapshotAsync()).map((file) => file.uri));
			for (const file of paths) {
				assert.ok(indexed.has(vscode.Uri.file(file).toString()));
			}
		} finally {
			handle.dispose();
			for (const file of paths) {
				fs.rmSync(file, { force: true, maxRetries: 10, retryDelay: 50 });
			}
		}
	});

	test('REC-25 cache restore reads zero unchanged files and only changed ones after restart', async () => {
		const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
		const paths = [1, 2, 3].map((n) =>
			path.join(workspaceRoot(), `index-cache-${n}-${suffix}.arxml`)
		);
		const cacheDir = tempCache();
		const cacheKey = `restart-${suffix}`;
		const cacheFile = path.join(cacheDir, 'workspace-index', `${cacheKey}.jsonl`);
		const handles: ServiceHandle[] = [];
		try {
			paths.forEach((file, index) => fs.writeFileSync(file, module(`Cache${index}`)));
			const first = await startService({ cacheDir, cacheKey, windowBytes: 1 });
			handles.push(first);
			await first.service.rebuild();
			const stats = first.service.stats();
			assert.ok(fs.existsSync(cacheFile), 'the finished build persisted the JSONL cache');
			first.dispose();
			handles.pop();

			const second = await startService({ cacheDir, cacheKey, windowBytes: 1 });
			handles.push(second);
			const unchangedReads = countTextReads(second.service);
			await second.service.rebuild();
			assert.strictEqual(unchangedReads.reads(), 0, 'unchanged files are never read on restart');
			assert.deepStrictEqual(second.service.stats(), stats);

			second.dispose();
			handles.pop();
			paths.forEach((file, index) => fs.writeFileSync(file, module(`RestartChanged${index}Longer`)));
			const third = await startService({ cacheDir, cacheKey, windowBytes: 1 });
			handles.push(third);
			const changedReads = countTextReads(third.service);
			await third.service.rebuild();
			assert.strictEqual(changedReads.reads(), 3, 'three changed files are reread');
			for (const file of paths) {
				assert.strictEqual(changedReads.byUri().get(vscode.Uri.file(file).toString()), 1);
			}
			const elements = (await third.service.snapshotAsync()).flatMap((file) => file.elements);
			assert.ok(elements.some((element) => element.path === '/Race/RestartChanged0Longer'));
		} finally {
			for (const handle of handles) {
				handle.dispose();
			}
			for (const file of paths) {
				fs.rmSync(file, { force: true, maxRetries: 10, retryDelay: 50 });
			}
			fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
		}
	});

	test('REC-26 prioritize marks the opened file and its directory siblings, not unrelated files', async () => {
		const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
		const packageDir = path.join(workspaceRoot(), `index-demand-pkg-${suffix}`);
		const otherDir = path.join(workspaceRoot(), `index-demand-other-${suffix}`);
		fs.mkdirSync(packageDir, { recursive: true });
		fs.mkdirSync(otherDir, { recursive: true });
		const openFile = path.join(packageDir, 'open.arxml');
		const siblingFiles = [path.join(packageDir, 'sib1.arxml'), path.join(packageDir, 'sib2.arxml')];
		const unrelatedFile = path.join(otherDir, 'unrelated.arxml');
		for (const file of [openFile, ...siblingFiles, unrelatedFile]) {
			fs.writeFileSync(file, module('Demand'));
		}
		const logs: string[] = [];
		const handle = await startService({ log: (line) => logs.push(line) });
		try {
			await handle.service.rebuild();
			const openUri = vscode.Uri.file(openFile);
			const tracked = handle.service.registerOpenDocument(openUri, () => module('Demand'));
			await sleep(50);
			await handle.service.whenEngineIndexSynced();
			const demanded = handle.service.demandSet();
			assert.ok(demanded.has(openUri.toString()), 'the opened file is demanded');
			for (const sibling of siblingFiles) {
				assert.ok(demanded.has(vscode.Uri.file(sibling).toString()), `sibling ${sibling} is demanded`);
			}
			assert.ok(
				!demanded.has(vscode.Uri.file(unrelatedFile).toString()),
				'an unrelated directory is not demanded'
			);
			assert.strictEqual(handle.service.progress().demandFiles, 3);
			const tooltip = (handle.service as unknown as { status: { tooltip: string } }).status.tooltip;
			assert.match(tooltip, /Demand: 3 files/);
			assert.strictEqual(logs.filter((line) => line.includes('[index] demand')).length, 1);
			handle.service.markProjectionStable(openUri);
			assert.strictEqual(
				logs.filter((line) => line.includes('[index] demand')).length,
				1,
				'a save of the same demand file does not reorder the set'
			);
			handle.service.markProjectionStable(vscode.Uri.file(unrelatedFile));
			assert.strictEqual(
				logs.filter((line) => line.includes('[index] demand')).length,
				2,
				'one boot-log line per demand reorder'
			);
			assert.ok(handle.service.demandSet().has(vscode.Uri.file(unrelatedFile).toString()));
			tracked.dispose();
		} finally {
			handle.dispose();
			fs.rmSync(packageDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
			fs.rmSync(otherDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
		}
	});

	test('REC-27 demand cap keeps the opened directory only and reports truncation', async () => {
		const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
		const capDir = path.join(workspaceRoot(), `index-demand-cap-${suffix}`);
		fs.mkdirSync(capDir, { recursive: true });
		const files: string[] = [];
		for (let index = 0; index < DEMAND_MAX_FILES + 5; index++) {
			const file = path.join(capDir, `cap-${String(index).padStart(3, '0')}.arxml`);
			fs.writeFileSync(file, '<AUTOSAR/>');
			files.push(file);
		}
		const logs: string[] = [];
		const handle = await startService({ log: (line) => logs.push(line) });
		try {
			await handle.service.rebuild();
			handle.service.prioritize(vscode.Uri.file(files[0]));
			assert.strictEqual(handle.service.demandSet().size, DEMAND_MAX_FILES);
			assert.strictEqual(handle.service.progress().demandFiles, DEMAND_MAX_FILES);
			const tooltip = (handle.service as unknown as { status: { tooltip: string } }).status.tooltip;
			assert.match(tooltip, /truncated/, 'the cap truncation is reported in the status tooltip');
			assert.match(tooltip, new RegExp(`Demand: ${DEMAND_MAX_FILES} files`));
			assert.ok(logs.some((line) => line.includes('truncated')), 'the boot log records truncation');
		} finally {
			handle.dispose();
			fs.rmSync(capDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
		}
	});

	test('REC-28 demand-first rebuild batches put demand files first and match a clean build', async () => {
		const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
		const packageDir = path.join(workspaceRoot(), `zz-demand-order-${suffix}`);
		fs.mkdirSync(packageDir, { recursive: true });
		const backlog = [0, 1, 2, 3].map((index) =>
			path.join(workspaceRoot(), `aa-demand-backlog-${suffix}-${index}.arxml`)
		);
		const openFile = path.join(packageDir, 'open.arxml');
		const siblingFiles = [path.join(packageDir, 'sib1.arxml'), path.join(packageDir, 'sib2.arxml')];
		for (const file of backlog) {fs.writeFileSync(file, module('Backlog'));}
		for (const file of [openFile, ...siblingFiles]) {fs.writeFileSync(file, module('Demand'));}
		const created = new Set([...backlog, openFile, ...siblingFiles].map((file) => vscode.Uri.file(file).toString()));
		const backlogUris = new Set(backlog.map((file) => vscode.Uri.file(file).toString()));
		const packageUris = new Set([openFile, ...siblingFiles].map((file) => vscode.Uri.file(file).toString()));
		const handle = await startService({ windowBytes: 1 });
		let clean: ServiceHandle | undefined;
		let tracked: vscode.Disposable | undefined;
		try {
			const loads = countLoadMany(handle.service);
			const workspace = engineWorkspace(handle.service) as unknown as {
				loadMany(
					files: readonly { uri: string; text: string }[],
					reset?: boolean,
					priority?: string
				): Promise<FileIndex[]>;
			};
			const realMany = workspace.loadMany.bind(workspace);
			let triggered = false;
			let progressAtOpen: ReturnType<IndexService['progress']> | undefined;
			workspace.loadMany = async (files, reset, priority) => {
				if (!triggered) {
					triggered = true;
					tracked = handle.service.registerOpenDocument(vscode.Uri.file(openFile), () => module('Demand'));
					progressAtOpen = handle.service.progress();
				}
				return realMany(files, reset, priority);
			};
			await handle.service.rebuild();
			await sleep(50);
			await handle.service.whenEngineIndexSynced();
			assert.ok(progressAtOpen !== undefined);
			assert.strictEqual(progressAtOpen.demandFiles, 3);
			assert.ok(progressAtOpen.demandPending > 0, 'demand files are pending when the build starts');
			assert.strictEqual(progressAtOpen.priority, 'demand');
			const afterOpen = loads.calls.slice(1).flatMap((call) => call.uris).filter((uri) => created.has(uri));
			const demandPositions = afterOpen
				.map((uri, position) => (packageUris.has(uri) ? position : -1))
				.filter((position) => position >= 0);
			const backlogPositions = afterOpen
				.map((uri, position) => (backlogUris.has(uri) ? position : -1))
				.filter((position) => position >= 0);
			assert.ok(demandPositions.length >= 3, `demand files were loaded after opening: ${afterOpen.join(',')}`);
			const lastDemand = Math.max(...demandPositions);
			assert.ok(
				backlogPositions.every((position) => position > lastDemand),
				`demand batches precede the remaining backlog: ${afterOpen.join(',')}`
			);
			assert.ok(
				loads.calls.some((call) => call.priority === 'demand'),
				'demand batches are marked with the demand priority'
			);
			await sleep(50);
			await handle.service.whenEngineIndexSynced();
			assert.strictEqual(handle.service.progress().demandPending, 0);
			clean = await startService({ windowBytes: 1 });
			await clean.service.rebuild();
			const dirtySnapshot = normalized(await handle.service.snapshotAsync());
			const cleanSnapshot = normalized(await clean.service.snapshotAsync());
			const createdSnapshot = (snapshot: FileIndex[]): FileIndex[] =>
				snapshot.filter((file) => created.has(file.uri));
			assert.deepStrictEqual(createdSnapshot(dirtySnapshot), createdSnapshot(cleanSnapshot));
			assert.deepStrictEqual(handle.service.stats(), clean.service.stats());
		} finally {
			tracked?.dispose();
			handle.dispose();
			clean?.dispose();
			for (const file of backlog) {fs.rmSync(file, { force: true, maxRetries: 10, retryDelay: 50 });}
			fs.rmSync(packageDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
		}
	});

	test('REC-29 a preempted rebuild never reports a file indexed without its projection', async () => {
		const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
		const files = [0, 1, 2, 3].map((index) =>
			path.join(workspaceRoot(), `index-preempt-${suffix}-${index}.arxml`)
		);
		for (const file of files) {fs.writeFileSync(file, module('Preempt'));}
		const handle = await startService({ windowBytes: 1 });
		try {
			const workspace = engineWorkspace(handle.service) as unknown as {
				loadMany(
					files: readonly { uri: string; text: string }[],
					reset?: boolean,
					priority?: string
				): Promise<FileIndex[]>;
			};
			const realMany = workspace.loadMany.bind(workspace);
			let triggered = false;
			let tracked: vscode.Disposable | undefined;
			workspace.loadMany = async (batch, reset, priority) => {
				const loaded = await realMany(batch, reset, priority);
				if (!triggered) {
					triggered = true;
					void handle.service.rebuild();
					tracked = handle.service.registerOpenDocument(vscode.Uri.file(files[0]), () => module('Preempt'));
				}
				return loaded;
			};
			await handle.service.rebuild();
			await sleep(50);
			await handle.service.whenEngineIndexSynced();
			const snapshot = await handle.service.snapshotAsync();
			const snapshotUris = new Set(snapshot.map((file) => file.uri));
			const internals = handle.service as unknown as { indexedFiles: Map<string, unknown> };
			for (const key of internals.indexedFiles.keys()) {
				assert.ok(snapshotUris.has(key), `indexed file without a projection: ${key}`);
			}
			assert.strictEqual(handle.service.stats().files, internals.indexedFiles.size);
			tracked?.dispose();
		} finally {
			handle.dispose();
			for (const file of files) {fs.rmSync(file, { force: true, maxRetries: 10, retryDelay: 50 });}
		}
	});

	test('REC-30 a demand re-read supersedes the cached projection before the next lookup', async () => {
		const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
		const file = path.join(workspaceRoot(), `index-demand-fresh-${suffix}.arxml`);
		fs.writeFileSync(file, module('Old'));
		const handle = await startService();
		try {
			await handle.service.rebuild();
			const before = await handle.service.snapshotAsync();
			assert.ok(before.some((entry) => entry.elements.some((element) => element.shortName === 'Old')));
			fs.writeFileSync(file, module('New'));
			const uri = vscode.Uri.file(file);
			handle.service.markProjectionStable(uri);
			assert.ok(handle.service.demandSet().has(uri.toString()));
			await handle.service.reindexFile(uri);
			await handle.service.whenEngineIndexSynced();
			const after = await handle.service.snapshotAsync();
			const fileIndex = after.find((entry) => entry.uri === uri.toString());
			assert.ok(fileIndex?.elements.some((element) => element.shortName === 'New'));
			assert.ok(!fileIndex?.elements.some((element) => element.shortName === 'Old'));
			const cached = (
				handle.service as unknown as { indexedFiles: Map<string, { file: FileIndex }> }
			).indexedFiles.get(uri.toString());
			assert.ok(cached?.file.elements.some((element) => element.shortName === 'New'));
		} finally {
			handle.dispose();
			fs.rmSync(file, { force: true, maxRetries: 10, retryDelay: 50 });
		}
	});
});
