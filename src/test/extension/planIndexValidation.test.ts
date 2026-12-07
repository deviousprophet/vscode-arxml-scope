/**
 * Plan rows INDEX-01…06 and VALID-01…04 at the extension boundary.
 *
 * Each row drives the real `IndexService` and `ValidationService` over the
 * Rust engine against files in the disposable test workspace. The engine is the
 * only index owner; these rows assert what it mirrors, never a TypeScript copy.
 */
import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

import type { FileIndex, IndexReference } from '../../core/index/indexModel';
import { createEngine } from '../../host/engine/coreEngine';
import type { CoreEngine } from '../../host/engine/coreEngine';
import { EngineClient } from '../../host/engine/engineClient';
import { enginePath } from '../../host/engine/engineLoader';
import { IndexService } from '../../host/indexService';
import { ValidationService } from '../../host/validationService';
import { fixtureText } from '../core/modelTestUtils';
import { sleep } from './testUtils';

const INDEXING = 'indexing';
const ROOT = path.resolve(__dirname, '..', '..', '..');

function workspaceRoot(): string {
	const folder = vscode.workspace.workspaceFolders?.[0];
	assert.ok(folder, 'the test host has a workspace folder');
	return folder!.uri.fsPath;
}

async function waitFor(
	what: string,
	predicate: () => boolean | Promise<boolean>,
	timeoutMs = 8000
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await predicate()) {
			return;
		}
		await sleep(50);
	}
	assert.fail(`timed out waiting for ${what}`);
}

function indexConfig(): vscode.WorkspaceConfiguration {
	return vscode.workspace.getConfiguration('arxmlScope.index');
}

function validationConfig(): vscode.WorkspaceConfiguration {
	return vscode.workspace.getConfiguration('arxmlScope.validation');
}

/** A disposable directory inside the test workspace, removed by the test. */
function tempDir(label: string): string {
	return fs.mkdtempSync(path.join(workspaceRoot(), `plan-${label}-`));
}

/** A minimal module; `body` is inserted before `</ECUC-MODULE-CONFIGURATION-VALUES>`. */
function moduleXml(packageName: string, moduleName: string, body = ''): string {
	return `<AUTOSAR><AR-PACKAGES><AR-PACKAGE><SHORT-NAME>${packageName}</SHORT-NAME><ELEMENTS><ECUC-MODULE-CONFIGURATION-VALUES><SHORT-NAME>${moduleName}</SHORT-NAME>${body}</ECUC-MODULE-CONFIGURATION-VALUES></ELEMENTS></AR-PACKAGE></AR-PACKAGES></AUTOSAR>`;
}

/** The target container shared by the INDEX-05 files. */
function targetXml(value: string, padding = ''): string {
	return moduleXml(
		'Plan',
		'Target',
		`<CONTAINERS><ECUC-CONTAINER-VALUE><SHORT-NAME>C</SHORT-NAME><PARAMETER-VALUES><ECUC-NUMERICAL-PARAM-VALUE><DEFINITION-REF DEST="ECUC-INTEGER-PARAM-DEF">/Plan/Target/C/N</DEFINITION-REF><VALUE>${value}</VALUE></ECUC-NUMERICAL-PARAM-VALUE></PARAMETER-VALUES></ECUC-CONTAINER-VALUE></CONTAINERS>`
	).replace('<AR-PACKAGES>', `${padding}<AR-PACKAGES>`);
}

/** A values file for the committed module-def fixture, with `count` out-of-range values. */
function valuesXml(count = 1): string {
	const parameters = Array.from(
		{ length: count },
		(_, index) =>
			`<ECUC-NUMERICAL-PARAM-VALUE><DEFINITION-REF DEST="ECUC-INTEGER-PARAM-DEF">/Synthetic/SampleModuleDef/Main/TimeoutSeconds</DEFINITION-REF><VALUE>${70000 + index}</VALUE></ECUC-NUMERICAL-PARAM-VALUE>`
	).join('');
	return `<AUTOSAR><AR-PACKAGES><AR-PACKAGE><SHORT-NAME>Synthetic</SHORT-NAME><ELEMENTS><ECUC-MODULE-CONFIGURATION-VALUES><SHORT-NAME>SampleModule</SHORT-NAME><DEFINITION-REF DEST="ECUC-MODULE-DEF">/Synthetic/SampleModuleDef</DEFINITION-REF><CONTAINERS><ECUC-CONTAINER-VALUE><SHORT-NAME>Main</SHORT-NAME><DEFINITION-REF DEST="ECUC-PARAM-CONF-CONTAINER-DEF">/Synthetic/SampleModuleDef/Main</DEFINITION-REF><PARAMETER-VALUES>${parameters}</PARAMETER-VALUES></ECUC-CONTAINER-VALUE></CONTAINERS></ECUC-MODULE-CONFIGURATION-VALUES></ELEMENTS></AR-PACKAGE></AR-PACKAGES></AUTOSAR>`;
}

/** One module with a missing definition tree, used by VALID-03. */
function missingDefinitionsXml(): string {
	return moduleXml(
		'Plan',
		'MissingModule',
		`<DEFINITION-REF DEST="ECUC-MODULE-DEF">/Plan/MissingModuleDef</DEFINITION-REF><CONTAINERS><ECUC-CONTAINER-VALUE><SHORT-NAME>Main</SHORT-NAME><DEFINITION-REF DEST="ECUC-PARAM-CONF-CONTAINER-DEF">/Plan/MissingModuleDef/Main</DEFINITION-REF><PARAMETER-VALUES><ECUC-NUMERICAL-PARAM-VALUE><DEFINITION-REF DEST="ECUC-INTEGER-PARAM-DEF">/Plan/MissingModuleDef/Main/Param</DEFINITION-REF><VALUE>1</VALUE></ECUC-NUMERICAL-PARAM-VALUE></PARAMETER-VALUES></ECUC-CONTAINER-VALUE></CONTAINERS>`
	);
}

/** One container declaration repeated in two files by VALID-04. */
const DUPLICATE_XML = moduleXml(
	'Plan',
	'Dup',
	'<CONTAINERS><ECUC-CONTAINER-VALUE><SHORT-NAME>C</SHORT-NAME><PARAMETER-VALUES><ECUC-NUMERICAL-PARAM-VALUE><DEFINITION-REF DEST="ECUC-INTEGER-PARAM-DEF">/Plan/Dup/C/N</DEFINITION-REF><VALUE>1</VALUE></ECUC-NUMERICAL-PARAM-VALUE></PARAMETER-VALUES></ECUC-CONTAINER-VALUE></CONTAINERS>'
);
const DUPLICATE_CONFLICT_XML = DUPLICATE_XML.replace('<VALUE>1</VALUE>', '<VALUE>2</VALUE>');

function referencePositions(references: readonly IndexReference[]): string[] {
	return references.map((reference) => `${reference.file}@${reference.range.start}-${reference.range.end}`);
}

/**
 * The skipped-file report is published only on the status item's tooltip and VS
 * Code exposes no status-bar accessor, so read the item the service owns.
 */
function statusTooltip(service: IndexService): string {
	const item = (service as unknown as { status?: vscode.StatusBarItem }).status;
	return typeof item?.tooltip === 'string' ? item.tooltip : '';
}

interface EngineIndex {
	service: IndexService;
	engine: CoreEngine;
	client: EngineClient;
	add(name: string, text: string): Promise<vscode.Uri>;
	has(uri: vscode.Uri): Promise<boolean>;
	dispose(): void;
}

/** A real engine plus the host service; `add` writes a file and reindexes it. */
async function engineIndex(): Promise<EngineIndex> {
	const client = await EngineClient.start({ binary: enginePath(ROOT), root: workspaceRoot() });
	const engine = createEngine(client, 'test');
	const service = new IndexService(engine);
	const folder = vscode.workspace.workspaceFolders![0];
	const added: string[] = [];
	return {
		service,
		engine,
		client,
		async add(name, text) {
			const uri = vscode.Uri.joinPath(folder.uri, name);
			fs.writeFileSync(uri.fsPath, text);
			added.push(uri.fsPath);
			await service.reindexFile(uri);
			return uri;
		},
		async has(uri) {
			const files = await service.snapshotAsync();
			return files.some((file: FileIndex) => file.uri === uri.toString());
		},
		dispose() {
			service.dispose();
			client.dispose();
			for (const file of added) {
				fs.rmSync(file, { force: true, maxRetries: 10, retryDelay: 50 });
			}
		}
	};
}

suite('plan index and validation rows (extension)', function () {
	this.timeout(30000);

	test('INDEX-01 a rename in one watch burst leaves one contribution and no duplicate path', async () => {
		const dir = tempDir('index-rename');
		const before = path.join(dir, 'before.arxml');
		const after = path.join(dir, 'after.arxml');
		const beforeUri = vscode.Uri.file(before);
		const afterUri = vscode.Uri.file(after);
		fs.writeFileSync(before, moduleXml('Plan', 'Renamed'));
		const index = await engineIndex();
		try {
			index.service.start();
			await waitFor('the initial index', () => index.has(beforeUri));
			// The watcher is created before the first build but can miss events for a
			// moment. Index a probe through the watcher first, then rename through the
			// VS Code file API so both sides of the rename are delivered.
			const probe = vscode.Uri.file(path.join(dir, 'watcher-probe.arxml'));
			fs.writeFileSync(probe.fsPath, moduleXml('Plan', 'WatcherProbe'));
			await waitFor('the watcher probe', () => index.has(probe), 20_000);
			await vscode.workspace.fs.rename(beforeUri, afterUri, { overwrite: false });
			await waitFor('the renamed file', () => index.has(afterUri));
			await waitFor('the old path to be dropped', async () => !(await index.has(beforeUri)), 20_000);

			const resolution = await index.service.resolveTargetAsync('/Plan/Renamed');
			assert.ok(resolution.ok, 'the renamed path resolves');
			assert.strictEqual(resolution.copies.length, 1, 'one contribution, no duplicate copy');
			assert.strictEqual(resolution.element.file, afterUri.toString());
		} finally {
			index.dispose();
			fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
		}
	});

	test('INDEX-02 an excluded file is picked up on rebuild only after the exclude is removed', async () => {
		const dir = tempDir('index-exclude');
		const excludedDir = path.join(dir, 'excluded');
		fs.mkdirSync(excludedDir);
		const file = path.join(excludedDir, 'generated.arxml');
		const fileUri = vscode.Uri.file(file);
		fs.writeFileSync(file, moduleXml('Plan', 'Excluded'));
		const index = await engineIndex();
		try {
			await indexConfig().update(
				'exclude',
				['**/plan-index-exclude-*/excluded/**'],
				vscode.ConfigurationTarget.Workspace
			);
			index.service.start();
			await waitFor('the initial excluded rebuild', () => !index.service.statusText().includes(INDEXING));

			fs.writeFileSync(file, moduleXml('Plan', 'Excluded'));
			await sleep(600);
			assert.strictEqual(await index.has(fileUri), false, 'an excluded file is not picked up by the watcher');

			await indexConfig().update('exclude', undefined, vscode.ConfigurationTarget.Workspace);
			await waitFor('the unexcluded rebuild', () => index.has(fileUri));
		} finally {
			index.dispose();
			await indexConfig().update('exclude', undefined, vscode.ConfigurationTarget.Workspace);
			fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
		}
	});

	test('INDEX-03 two saves inside the debounce window cause one reindex', async () => {
		const dir = tempDir('index-debounce');
		const file = path.join(dir, 'saved.arxml');
		fs.writeFileSync(file, moduleXml('Plan', 'SavedOne'));
		const index = await engineIndex();
		try {
			index.service.start();
			await waitFor('the initial index', async () => (await index.service.resolveTargetAsync('/Plan/SavedOne')).ok);
			await waitFor('the initial build to settle', () => !index.service.statusText().includes(INDEXING));

			const before = index.service.revision;
			fs.writeFileSync(file, moduleXml('Plan', 'SavedOne'));
			fs.writeFileSync(file, moduleXml('Plan', 'SavedTwo'));
			await waitFor('the debounced reindex', async () => (await index.service.resolveTargetAsync('/Plan/SavedTwo')).ok);
			await sleep(600);

			assert.strictEqual(index.service.revision - before, 1, 'two saves in one burst cause one reindex');
			assert.strictEqual(
				(await index.service.resolveTargetAsync('/Plan/SavedOne')).ok,
				false,
				'the replaced path is gone'
			);
		} finally {
			index.dispose();
			fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
		}
	});

	test('INDEX-04 disabling and re-enabling during a build does not serve the stale read', async () => {
		const dir = tempDir('index-toggle');
		const file = path.join(dir, 'race.arxml');
		fs.writeFileSync(file, moduleXml('Plan', 'Old'));
		const index = await engineIndex();
		try {
			index.service.start();
			await waitFor('the initial index', async () => (await index.service.resolveTargetAsync('/Plan/Old')).ok);

			await indexConfig().update('enabled', false, vscode.ConfigurationTarget.Workspace);
			await waitFor('the disabled index to clear', () => index.service.size === 0);
			fs.writeFileSync(file, moduleXml('Plan', 'New'));
			await indexConfig().update('enabled', true, vscode.ConfigurationTarget.Workspace);

			await waitFor('the fresh rebuild', async () => (await index.service.resolveTargetAsync('/Plan/New')).ok);
			assert.strictEqual(
				(await index.service.resolveTargetAsync('/Plan/Old')).ok,
				false,
				'the stale read is not served'
			);
			await sleep(300);
			assert.strictEqual(
				(await index.service.resolveTargetAsync('/Plan/Old')).ok,
				false,
				'the fresh generation remains'
			);
			assert.strictEqual(index.service.stats().files, 1);
		} finally {
			index.dispose();
			await indexConfig().update('enabled', undefined, vscode.ConfigurationTarget.Workspace);
			fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
		}
	});

	test('INDEX-05 the reference map after 50 target edits equals a fresh build', async () => {
		const dir = tempDir('index-refs');
		const holder = path.join(dir, 'holder.arxml');
		const target = path.join(dir, 'target.arxml');
		const holderUri = vscode.Uri.file(holder);
		const targetUri = vscode.Uri.file(target);
		fs.writeFileSync(
			holder,
			moduleXml(
				'Plan',
				'Holder',
				'<CONTAINERS><ECUC-CONTAINER-VALUE><SHORT-NAME>H</SHORT-NAME><REFERENCE-VALUES><ECUC-REFERENCE-VALUE><DEFINITION-REF DEST="ECUC-REFERENCE-DEF">/Plan/Holder/Def/Ref</DEFINITION-REF><VALUE-REF DEST="ECUC-CONTAINER-VALUE">/Plan/Target/C</VALUE-REF></ECUC-REFERENCE-VALUE></REFERENCE-VALUES></ECUC-CONTAINER-VALUE></CONTAINERS>'
			)
		);
		fs.writeFileSync(target, targetXml('0'));
		const index = await engineIndex();
		try {
			await index.service.reindexFile(holderUri);
			await index.service.reindexFile(targetUri);
			const first = (await index.service.snapshotAsync())
				.flatMap((file) => file.elements)
				.find((element) => element.path === '/Plan/Target/C');
			assert.ok(first, 'the target resolves');
			assert.strictEqual((await index.service.referencesForAsync(first)).length, 1, 'the holder reference resolves');

			for (let edit = 0; edit < 50; edit++) {
				fs.writeFileSync(target, targetXml(String(edit), '\n'.repeat(edit % 5)));
				await index.service.reindexFile(targetUri);
			}

			const incrementalTarget = (await index.service.snapshotAsync())
				.flatMap((file) => file.elements)
				.find((element) => element.path === '/Plan/Target/C');
			assert.ok(incrementalTarget, 'the edited target resolves');
			const incremental = referencePositions(await index.service.referencesForAsync(incrementalTarget));

			const freshClient = await EngineClient.start({ binary: enginePath(ROOT), root: workspaceRoot() });
			try {
				const loaded = await freshClient.request(
					'index.loadMany',
					{ reset: true },
					JSON.stringify([
						{ uri: holderUri.toString(), text: fs.readFileSync(holder, 'utf8') },
						{ uri: targetUri.toString(), text: fs.readFileSync(target, 'utf8') }
					]),
					120_000
				);
				assert.ok(loaded.header.ok, String(loaded.header.reason ?? 'fresh engine failed'));
				const loadedFiles = JSON.parse(loaded.body.toString('utf8')) as FileIndex[];
				const freshTarget = loadedFiles
					.flatMap((file) => file.elements)
					.find((element) => element.path === '/Plan/Target/C');
				assert.ok(freshTarget, 'the fresh target resolves');
				const references = await freshClient.request('index.referencesFor', { element: freshTarget });
				assert.ok(references.header.ok, String(references.header.reason ?? 'fresh engine failed'));
				const rebuilt = referencePositions(JSON.parse(references.body.toString('utf8')) as IndexReference[]);

				assert.strictEqual(incremental.length, 1, 'the reference survives every edit');
				assert.deepStrictEqual(incremental, rebuilt, 'the incremental map equals a fresh build');
			} finally {
				freshClient.dispose();
			}
		} finally {
			index.dispose();
			fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
		}
	});

	test('INDEX-06 a file over maxFileSizeMB is skipped and reported, never partially indexed', async () => {
		const dir = tempDir('index-size');
		const small = path.join(dir, 'small.arxml');
		const big = path.join(dir, 'big.arxml');
		const bigUri = vscode.Uri.file(big);
		fs.writeFileSync(small, moduleXml('Plan', 'Small'));
		const index = await engineIndex();
		try {
			await indexConfig().update('maxFileSizeMB', 1, vscode.ConfigurationTarget.Workspace);
			await index.service.rebuild();
			const baseline = index.service.stats();

			const padding = ' '.repeat(1024 * 1024 + 64);
			fs.writeFileSync(
				big,
				`<AUTOSAR><AR-PACKAGES><AR-PACKAGE><SHORT-NAME>Plan</SHORT-NAME><ELEMENTS>${padding}<ECUC-MODULE-CONFIGURATION-VALUES><SHORT-NAME>Big</SHORT-NAME></ECUC-MODULE-CONFIGURATION-VALUES></ELEMENTS></AR-PACKAGE></AR-PACKAGES></AUTOSAR>`
			);
			await index.service.rebuild();

			assert.strictEqual(await index.has(bigUri), false, 'the oversized file has no contribution');
			assert.strictEqual((await index.service.resolveTargetAsync('/Plan/Big')).ok, false, 'nothing from it is indexed');
			assert.strictEqual(index.service.stats().elements, baseline.elements, 'no partial elements are served');
			assert.strictEqual(index.service.stats().files, baseline.files, 'the skipped file is not counted');
			const tooltip = statusTooltip(index.service);
			assert.ok(tooltip.includes('Skipped:'), tooltip);
			assert.ok(tooltip.includes('big.arxml'), tooltip);
			assert.ok(
				tooltip.includes('(over arxmlScope.index.maxFileSizeMB = 1 MB)'),
				`the one reason names the threshold: ${tooltip}`
			);
			assert.ok(!/encoding or unreadable/.test(tooltip), 'no three-way fallback list');
		} finally {
			index.dispose();
			await indexConfig().update('maxFileSizeMB', undefined, vscode.ConfigurationTarget.Workspace);
			fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
		}
	});

	test('UX-14 an undecodable file reports the encoding reason, not the size cap', async () => {
		const dir = tempDir('index-encoding');
		const bad = path.join(dir, 'utf32.arxml');
		// UTF-32LE BOM: detection refuses it instead of decoding mojibake.
		fs.writeFileSync(bad, Buffer.from([0xff, 0xfe, 0x00, 0x00, 0x3c, 0x00, 0x00, 0x00]));
		const index = await engineIndex();
		try {
			await index.service.rebuild();
			const tooltip = statusTooltip(index.service);
			assert.ok(tooltip.includes('utf32.arxml'), tooltip);
			assert.ok(tooltip.includes('(unsupported encoding)'), `one reason with no cap hint: ${tooltip}`);
			assert.ok(!/maxFileSizeMB/.test(tooltip), 'an encoding refusal does not blame the size cap');
			assert.ok(!/encoding or unreadable/.test(tooltip), 'no three-way fallback list');
		} finally {
			index.dispose();
			// The refused read stream's handle may still be closing on Windows.
			await sleep(250);
			fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
		}
	});

	test('VALID-01 a severity change republishes diagnostics without a reindex', async () => {
		const index = await engineIndex();
		await index.add('plan-validation-definitions.arxml', fixtureText('index/module-def.arxml'));
		const valuesUri = await index.add('plan-validation-severity.arxml', valuesXml());
		const validation = new ValidationService(index.service);
		try {
			// The activated extension can validate the same workspace with its own
			// collection, so read the collection this service owns.
			const published = (): readonly vscode.Diagnostic[] => validation.diagnosticsFor(valuesUri.toString());
			const severity = (): vscode.DiagnosticSeverity | undefined =>
				published().find((item) => item.code === 'valueOutOfRange')?.severity;
			await waitFor('the warning', () => severity() === vscode.DiagnosticSeverity.Warning);
			const revision = index.service.revision;

			await validationConfig().update(
				'severities',
				{ valueOutOfRange: 'error' },
				vscode.ConfigurationTarget.Workspace
			);
			await waitFor('the republished error', () => severity() === vscode.DiagnosticSeverity.Error);

			assert.strictEqual(index.service.revision, revision, 'no reindex accompanied the change');
			assert.strictEqual(published().filter((item) => item.code === 'valueOutOfRange').length, 1);
		} finally {
			validation.dispose();
			index.dispose();
			await validationConfig().update('severities', undefined, vscode.ConfigurationTarget.Workspace);
		}
	});

	test('VALID-02 cap 0 keeps every diagnostic and publishes no summary', async () => {
		const index = await engineIndex();
		await index.add('plan-validation-cap-definitions.arxml', fixtureText('index/module-def.arxml'));
		const valuesUri = await index.add('plan-validation-cap.arxml', valuesXml(510));
		let validation: ValidationService | undefined;
		try {
			await validationConfig().update('maxDiagnosticsPerFile', 0, vscode.ConfigurationTarget.Workspace);
			await validationConfig().update('maxDiagnostics', 0, vscode.ConfigurationTarget.Workspace);
			validation = new ValidationService(index.service);

			const problems = (): vscode.Diagnostic[] => vscode.languages.getDiagnostics(valuesUri);
			await waitFor(
				'all out-of-range diagnostics',
				() => problems().filter((item) => item.code === 'valueOutOfRange').length === 510
			);
			assert.strictEqual(problems().filter((item) => item.code === 'diagnosticCap').length, 0);
		} finally {
			validation?.dispose();
			index.dispose();
			await validationConfig().update('maxDiagnosticsPerFile', undefined, vscode.ConfigurationTarget.Workspace);
			await validationConfig().update('maxDiagnostics', undefined, vscode.ConfigurationTarget.Workspace);
		}
	});

	test('VALID-03 a missing module definition is one diagnostic with its children counted', async () => {
		const index = await engineIndex();
		const valuesUri = await index.add('plan-validation-missing.arxml', missingDefinitionsXml());
		const validation = new ValidationService(index.service);
		try {
			const missing = (): vscode.Diagnostic[] =>
				vscode.languages.getDiagnostics(valuesUri).filter((item) => item.code === 'missingDefinition');
			await waitFor('the grouped module diagnostic', () => missing().length === 1);
			assert.ok(missing()[0].message.includes('/Plan/MissingModuleDef'), missing()[0].message);
			assert.ok(missing()[0].message.includes('3 instances'), missing()[0].message);
		} finally {
			validation.dispose();
			index.dispose();
		}
	});

	test('VALID-04 a cross-file conflict is not reported when one file is excluded', async () => {
		const index = await engineIndex();
		const firstUri = await index.add('plan-validation-dup-a.arxml', DUPLICATE_XML);
		const secondUri = await index.add('plan-validation-dup-b.arxml', DUPLICATE_CONFLICT_XML);
		const duplicates = (uri: vscode.Uri): vscode.Diagnostic[] =>
			vscode.languages.getDiagnostics(uri).filter((item) => item.code === 'duplicateShortName');
		let validation: ValidationService | undefined;
		try {
			await validationConfig().update('crossFileRules', 'always', vscode.ConfigurationTarget.Workspace);
			validation = new ValidationService(index.service);
			await waitFor('the cross-file duplicate', () => duplicates(firstUri).length > 0);

			await indexConfig().update('exclude', ['**/plan-validation-dup-b.arxml'], vscode.ConfigurationTarget.Workspace);
			await index.service.reindexFile(secondUri);
			assert.strictEqual(await index.has(secondUri), false);

			await waitFor('the duplicate to disappear', () => duplicates(firstUri).length === 0);
			assert.strictEqual(duplicates(secondUri).length, 0);
		} finally {
			validation?.dispose();
			index.dispose();
			await indexConfig().update('exclude', undefined, vscode.ConfigurationTarget.Workspace);
			await validationConfig().update('crossFileRules', undefined, vscode.ConfigurationTarget.Workspace);
		}
	});
});
