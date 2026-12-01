/**
 * The rebuild/read race at the extension boundary.
 *
 * A file read that starts before a rebuild and finishes after the rebuild's
 * snapshot must not apply its older result. The injected reader holds the first
 * read open so the ordering is deterministic.
 */
import * as assert from 'assert';
import * as fs from 'fs';
import * as vscode from 'vscode';

import type { FileIndex } from '../../core/index/indexModel';
import { IndexService } from '../../host/indexService';

function fileOf(uri: string, label: string): FileIndex {
	return {
		uri,
		packages: [],
		elements: [
			{
				kind: 'container',
				path: `/Race/${label}`,
				shortName: label,
				file: uri,
				range: { start: 0, end: 1 },
			},
		],
		references: [],
		definitions: [],
	};
}

async function waitForRelease(current: () => (() => void) | undefined): Promise<() => void> {
	while (true) {
		const release = current();
		if (release) {
			return release;
		}
		await new Promise((resolve) => setTimeout(resolve, 0));
	}
}

async function waitForNewElement(service: IndexService): Promise<void> {
	const deadline = Date.now() + 5000;
	while (Date.now() < deadline && service.workspaceIndex.element('/Race/NEW') === undefined) {
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

suite('index service rebuild race (extension)', function () {
	this.timeout(20000);

	test('a read that started before a rebuild cannot overwrite the snapshot', async () => {
		const folder = vscode.workspace.workspaceFolders?.[0];
		assert.ok(folder, 'the test host has a workspace folder');
		const uri = vscode.Uri.joinPath(folder!.uri, `index-race-${Date.now()}.arxml`);
		fs.writeFileSync(uri.fsPath, '<AUTOSAR/>');
		let calls = 0;
		let pendingRelease: (() => void) | undefined;
		const service = new IndexService(async (readUri) => {
			if (readUri.toString() !== uri.toString()) {
				return undefined;
			}
			calls++;
			if (calls === 1) {
				await new Promise<void>((resolve) => {
					pendingRelease = resolve;
				});
				return fileOf(readUri.toString(), 'OLD');
			}
			return fileOf(readUri.toString(), 'NEW');
		});
		try {
			const first = service.reindexFile(uri, false);
			const release = await waitForRelease(() => pendingRelease);
			await service.rebuild();
			release();
			await first;
			// The stale read schedules its own retry; wait for the new content.
			await waitForNewElement(service);
			assert.strictEqual(service.workspaceIndex.element('/Race/OLD'), undefined);
			assert.strictEqual(service.workspaceIndex.element('/Race/NEW')?.shortName, 'NEW');
		} finally {
			service.dispose();
			fs.rmSync(uri.fsPath, { force: true, maxRetries: 10, retryDelay: 50 });
		}
	});

	test('a stable save skips exactly one watcher reindex', async () => {
		const folder = vscode.workspace.workspaceFolders?.[0];
		assert.ok(folder, 'the test host has a workspace folder');
		const uri = vscode.Uri.joinPath(folder!.uri, `index-stable-${Date.now()}.arxml`);
		fs.writeFileSync(uri.fsPath, '<AUTOSAR/>');
		let calls = 0;
		const service = new IndexService(async (readUri) => {
			calls++;
			return fileOf(readUri.toString(), 'STABLE');
		});
		const schedule = (target: vscode.Uri): void =>
			(service as unknown as { schedule(uri: vscode.Uri): void }).schedule(target);
		const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
		try {
			await service.reindexFile(uri, false);
			calls = 0;
			service.markProjectionStable(uri);
			schedule(uri);
			await delay(350);
			assert.strictEqual(calls, 0, 'the marked save must not re-read the file');
			schedule(uri);
			await delay(350);
			assert.strictEqual(calls, 1, 'the mark is one-shot');
		} finally {
			service.dispose();
			fs.rmSync(uri.fsPath, { force: true, maxRetries: 10, retryDelay: 50 });
		}
	});

	test('an unindexed file ignores the stable mark', async () => {
		const folder = vscode.workspace.workspaceFolders?.[0];
		assert.ok(folder, 'the test host has a workspace folder');
		const uri = vscode.Uri.joinPath(folder!.uri, `index-unstable-${Date.now()}.arxml`);
		fs.writeFileSync(uri.fsPath, '<AUTOSAR/>');
		let calls = 0;
		const service = new IndexService(async (readUri) => {
			calls++;
			return fileOf(readUri.toString(), 'UNSTABLE');
		});
		const schedule = (target: vscode.Uri): void =>
			(service as unknown as { schedule(uri: vscode.Uri): void }).schedule(target);
		try {
			service.markProjectionStable(uri);
			schedule(uri);
			await new Promise((resolve) => setTimeout(resolve, 350));
			assert.strictEqual(calls, 1, 'an unknown file must still be indexed');
		} finally {
			service.dispose();
			fs.rmSync(uri.fsPath, { force: true, maxRetries: 10, retryDelay: 50 });
		}
	});

	test('an open-document projection wins over the disk reader', async () => {
		const folder = vscode.workspace.workspaceFolders?.[0];
		assert.ok(folder, 'the test host has a workspace folder');
		const uri = vscode.Uri.joinPath(folder!.uri, `index-projection-${Date.now()}.arxml`);
		fs.writeFileSync(uri.fsPath, '<AUTOSAR/>');
		let reads = 0;
		const service = new IndexService(
			async (readUri) => {
				reads++;
				return fileOf(readUri.toString(), 'DISK');
			},
			async (projectedUri) => fileOf(projectedUri.toString(), 'PROJECTED')
		);
		try {
			await service.reindexFile(uri, false);
			assert.strictEqual(reads, 0, 'the projection is preferred');
			assert.ok(service.workspaceIndex.element('/Race/PROJECTED'));
			assert.strictEqual(service.workspaceIndex.element('/Race/DISK'), undefined);
		} finally {
			service.dispose();
			fs.rmSync(uri.fsPath, { force: true, maxRetries: 10, retryDelay: 50 });
		}
	});

	test('a projection failure falls back to the disk reader', async () => {
		const folder = vscode.workspace.workspaceFolders?.[0];
		assert.ok(folder, 'the test host has a workspace folder');
		const uri = vscode.Uri.joinPath(folder!.uri, `index-projection-fail-${Date.now()}.arxml`);
		fs.writeFileSync(uri.fsPath, '<AUTOSAR/>');
		const service = new IndexService(
			async (readUri) => fileOf(readUri.toString(), 'DISK'),
			async () => {
				throw new Error('engine gone');
			}
		);
		try {
			await service.reindexFile(uri, false);
			assert.ok(service.workspaceIndex.element('/Race/DISK'));
		} finally {
			service.dispose();
			fs.rmSync(uri.fsPath, { force: true, maxRetries: 10, retryDelay: 50 });
		}
	});
});
