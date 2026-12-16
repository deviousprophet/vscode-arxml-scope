/**
 * Index service behaviour at the extension boundary: rebuild races, the stable
 * save mark, and open-document text. The engine owns parsing; the service owns
 * the queue and the change bookkeeping.
 */
import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

import { createEngine } from '../../host/engine/coreEngine';
import type { CoreEngine } from '../../host/engine/coreEngine';
import type { FileIndex } from '../../core/index/indexModel';
import { EngineClient } from '../../host/engine/engineClient';
import { enginePath } from '../../host/engine/engineLoader';
import { IndexService } from '../../host/indexService';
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

async function startService(): Promise<ServiceHandle> {
	const client = await EngineClient.start({ binary: enginePath(ROOT), root: workspaceRoot() });
	const engine = createEngine(client, 'test');
	const service = new IndexService(engine);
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

	test('a key that arrives mid-build is read once during drain', async () => {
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
});
