/**
 * The index size rule: background discovery stops at
 * `arxmlScope.index.maxFileSizeMB`, but an explicitly opened ECUC editor is
 * indexed regardless. Closing it returns the file to the discovery rule.
 */
import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

import { buildEcucArxml } from '../benchmarks/ecucLargeFixture';
import { createEngine } from '../../host/engine/coreEngine';
import { EngineClient } from '../../host/engine/engineClient';
import { enginePath } from '../../host/engine/engineLoader';
import { IndexService } from '../../host/indexService';
import { repoRoot } from './testUtils';

const LIMIT_KEY = 'maxFileSizeMB';
const ONE_MIB = 1024 * 1024;

suite('index size cap (explicitly opened files)', () => {
	test('an opened buffer above the cap is indexed until it closes', async function () {
		this.timeout(60_000);
		const folder = vscode.workspace.workspaceFolders?.[0];
		assert.ok(folder, 'the test host has a workspace folder');
		const dir = fs.mkdtempSync(path.join(folder.uri.fsPath, 'arxml-index-cap-'));
		const file = path.join(dir, 'large.arxml');
		const text = buildEcucArxml('left', { moduleCount: 1 });
		assert.ok(Buffer.byteLength(text, 'utf8') > ONE_MIB, 'the fixture is above the 1 MiB cap');
		fs.writeFileSync(file, text, 'utf8');
		const uri = vscode.Uri.file(file);

		const config = vscode.workspace.getConfiguration('arxmlScope.index');
		const saved = config.get<number>(LIMIT_KEY);
		const client = await EngineClient.start({ binary: enginePath(repoRoot), root: folder.uri.fsPath });
		const engine = createEngine(client, 'cap-test');
		const service = new IndexService(engine);
		try {
			await config.update(LIMIT_KEY, 1, vscode.ConfigurationTarget.Workspace);
			await service.rebuild();
			assert.strictEqual(service.size, 0, 'background discovery skips the over-cap file');
			const parsed = await service.fileIndexAsync(uri, text);
			assert.ok(parsed.elements.length > 0, 'the fixture is valid ECUC');

			const tracked = service.registerOpenDocument(uri, () => text);
			await service.reindexFile(uri);
			assert.strictEqual(
				service.size,
				1,
				`an explicitly opened buffer bypasses the cap (${JSON.stringify(await service.snapshotAsync())})`
			);
			const snapshot = await service.snapshotAsync();
			assert.ok(
				snapshot.some((fileIndex) => fileIndex.uri === uri.toString()),
				'the open file contributes to the workspace index'
			);

			tracked.dispose();
			await service.reindexFile(uri);
			assert.strictEqual(service.size, 0, 'closing the editor returns the file to the background rule');
		} finally {
			await config.update(LIMIT_KEY, saved, vscode.ConfigurationTarget.Workspace);
			service.dispose();
			client.dispose();
			fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
		}
	});

	test('a rebuild keeps an over-cap open buffer indexed', async function () {
		this.timeout(60_000);
		const folder = vscode.workspace.workspaceFolders?.[0];
		assert.ok(folder, 'the test host has a workspace folder');
		const dir = fs.mkdtempSync(path.join(folder.uri.fsPath, 'arxml-index-cap-rebuild-'));
		const file = path.join(dir, 'large.arxml');
		const text = buildEcucArxml('left', { moduleCount: 1 });
		assert.ok(Buffer.byteLength(text, 'utf8') > ONE_MIB, 'the fixture is above the 1 MiB cap');
		fs.writeFileSync(file, text, 'utf8');
		const uri = vscode.Uri.file(file);

		const config = vscode.workspace.getConfiguration('arxmlScope.index');
		const saved = config.get<number>(LIMIT_KEY);
		const client = await EngineClient.start({ binary: enginePath(repoRoot), root: folder.uri.fsPath });
		const engine = createEngine(client, 'cap-rebuild-test');
		const service = new IndexService(engine);
		try {
			await config.update(LIMIT_KEY, 1, vscode.ConfigurationTarget.Workspace);
			const tracked = service.registerOpenDocument(uri, () => text);
			await service.rebuild();
			assert.strictEqual(service.size, 1, 'the rebuild reads the tracked buffer, not disk');
			tracked.dispose();
		} finally {
			await config.update(LIMIT_KEY, saved, vscode.ConfigurationTarget.Workspace);
			service.dispose();
			client.dispose();
			fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
		}
	});
});
