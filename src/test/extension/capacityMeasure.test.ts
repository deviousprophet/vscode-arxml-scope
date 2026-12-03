/**
 * Opt-in measurement of a real ECUC editor open at a large size.
 *
 * Not part of the normal suite. It builds a synthetic `.arxml`, starts the real
 * Rust engine, and calls the real `EcucEditorProvider` with a stub webview panel
 * so the measured path is the same scan, row build, engine open and engine rows
 * an open uses. The warning limit is raised for the run (configuration, not a
 * feature flag), because at the default limit the open would wait for a modal.
 *
 * The 200 MiB case is memory-heavy; run it alone and give it a long timeout:
 *
 *   npm run engine:build
 *   ARXML_SCOPE_CAPACITY=1 ARXML_SCOPE_CAPACITY_MIB=100 npx vscode-test --fgrep "CAPACITY-MEASURE" --timeout 600000
 *   ARXML_SCOPE_CAPACITY=1 ARXML_SCOPE_CAPACITY_MIB=200 npx vscode-test --fgrep "CAPACITY-MEASURE" --timeout 900000
 *
 * Desktop VS Code refuses to synchronize extension-host text documents above
 * 50 MB ("Files above 50MB cannot be synchronized with extensions"). Above that
 * size the harness feeds the provider a read-only document shape backed by the
 * generated text and prints `documentSource: "synthetic"`; the provider, scan,
 * rows and engine are still the real ones. Below it the real `TextDocument` and
 * one edit round trip are measured.
 *
 * The line printed starts with `CAPACITY-MEASURE`. Record it in
 * `docs/contributor/BENCHMARKS.md`.
 */
import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

import { buildEcucArxml } from '../benchmarks/ecucLargeFixture';
import { resolveEngine } from '../../host/engine/engineLoader';
import type { CoreEngine } from '../../host/engine/coreEngine';
import { EcucEditorProvider } from '../../host/ecucEditorProvider';
import { repoRoot, sleep } from './testUtils';

const MiB = 1024 * 1024;
/** Desktop VS Code refuses to synchronize extension-host documents above 50MB. */
const EXTENSION_HOST_DOCUMENT_LIMIT_BYTES = 50 * 1000 * 1000;
/** The default fixture is 12 modules of about 25.9 MiB per side. */
const DEFAULT_FIXTURE_MIB = 25.9;
const DEFAULT_FIXTURE_MODULES = 12;

interface MeasuredMessage {
	at: number;
	type?: string;
	document?: { rows?: unknown[] };
}

interface StubPanel {
	panel: vscode.WebviewPanel;
	messages: MeasuredMessage[];
	send(message: unknown): Promise<void>;
}

function stubPanel(messages: MeasuredMessage[]): StubPanel {
	const listeners: Array<(message: unknown) => void> = [];
	const raw = {
		webview: {
			options: {},
			html: '',
			onDidReceiveMessage: (listener: (message: unknown) => void) => {
				listeners.push(listener);
				return new vscode.Disposable(() => undefined);
			},
			postMessage: (message: unknown) => {
				messages.push({ at: Date.now(), ...(message as Omit<MeasuredMessage, 'at'>) });
				return Promise.resolve(true);
			},
		},
		reveal: () => undefined,
		onDidDispose: () => new vscode.Disposable(() => undefined),
	};
	return {
		panel: raw as unknown as vscode.WebviewPanel,
		messages,
		send: async (message) => {
			for (const listener of listeners) {
				listener(message);
			}
		},
	};
}

async function waitFor(what: string, predicate: () => boolean, timeoutMs: number): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) {
			return;
		}
		await sleep(50);
	}
	assert.fail(`timed out waiting for ${what}`);
}

function documents(messages: MeasuredMessage[]): MeasuredMessage[] {
	return messages.filter((message) => message.type === 'document');
}

/**
 * Above VS Code's extension-host document limit no real `TextDocument` can be
 * created, so the provider gets a read-only shape backed by the generated text.
 * Everything below that point is the real provider, scan, row build and engine;
 * only VS Code's own document synchronization is skipped.
 */
function syntheticDocument(uri: vscode.Uri, text: string): vscode.TextDocument {
	return {
		uri,
		getText: () => text,
		isDirty: false,
		version: 1,
		save: async () => true,
		positionAt: () => new vscode.Position(0, 0),
	} as unknown as vscode.TextDocument;
}

suite('capacity measurement (opt-in)', () => {
	test('CAPACITY-MEASURE real provider and engine open at the configured size', async function (this: Mocha.Context) {
		if (!process.env.ARXML_SCOPE_CAPACITY) {
			this.skip();
		}
		this.timeout(900_000);

		const targetMiB = Number(process.env.ARXML_SCOPE_CAPACITY_MIB ?? '100');
		assert.ok(Number.isFinite(targetMiB) && targetMiB > 0, 'ARXML_SCOPE_CAPACITY_MIB is a positive number');
		const moduleCount = Math.max(1, Math.round((targetMiB * DEFAULT_FIXTURE_MODULES) / DEFAULT_FIXTURE_MIB));
		const text = buildEcucArxml('left', { moduleCount });
		const bytes = Buffer.byteLength(text, 'utf8');
		const actualMiB = bytes / MiB;

		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arxml-capacity-'));
		const uri = vscode.Uri.file(path.join(dir, 'capacity.arxml'));
		const realDocument = bytes <= EXTENSION_HOST_DOCUMENT_LIMIT_BYTES;
		if (realDocument) {
			fs.writeFileSync(uri.fsPath, text);
		}
		const documentSource = realDocument ? 'text-document' : 'synthetic';
		const config = vscode.workspace.getConfiguration('arxmlScope.ecuc');
		let engine: CoreEngine | undefined;
		const baselineRss = process.memoryUsage().rss;
		let peakRss = baselineRss;
		const sampler = setInterval(() => {
			peakRss = Math.max(peakRss, process.memoryUsage().rss);
		}, 25);

		const realShowWarning = vscode.window.showWarningMessage;
		try {
			// The measurement drives the editor path, not the warning. Keep the limit at
			// the platform ceiling and answer the modal with Open Anyway for larger sizes.
			await config.update('largeFileLimitMB', 50, vscode.ConfigurationTarget.Workspace);
			(vscode.window as unknown as { showWarningMessage: typeof vscode.window.showWarningMessage }).showWarningMessage =
				(async () => 'Open Anyway') as typeof vscode.window.showWarningMessage;
			engine = await resolveEngine(repoRoot);
			const provider = new EcucEditorProvider(undefined, vscode.Uri.file(repoRoot), undefined, engine);
			const document = realDocument
				? await vscode.workspace.openTextDocument(uri)
				: syntheticDocument(uri, text);
			const messages: MeasuredMessage[] = [];
			const stub = stubPanel(messages);

			const openStart = Date.now();
			provider.resolveCustomTextEditor(document, stub.panel, new vscode.CancellationTokenSource().token);
			const readyAt = Date.now();
			await stub.send({ type: 'ready' });

			await waitFor('the first rows', () => documents(messages).length >= 1, 120_000);
			// The engine opens concurrently and pushes its own rows. Give it time for
			// the large document, then settle on a short quiet window.
			await waitFor('the second row post', () => documents(messages).length >= 2, 180_000);
			let lastCount = -1;
			let quietSince = Date.now();
			while (Date.now() - quietSince < 2_000) {
				if (messages.length !== lastCount) {
					lastCount = messages.length;
					quietSince = Date.now();
				}
				await sleep(50);
			}
			const docs = documents(messages);
			const first = docs[0];
			const last = docs[docs.length - 1];
			const firstRows = first.document?.rows?.length ?? 0;

			// One edit round trip: an accepted edit is answered by the engine or by a
			// full rescan, whichever path the session takes. A synthetic document has
			// no real text buffer, so the round trip is only measured on the real path.
			let editRoundTripMs: number | undefined;
			if (realDocument) {
				const messageCount = messages.length;
				const edit = new vscode.WorkspaceEdit();
				edit.insert(document.uri, new vscode.Position(0, 0), ' ');
				const editStart = Date.now();
				await vscode.workspace.applyEdit(edit);
				await waitFor('the edit reply', () => messages.length > messageCount, 120_000);
				editRoundTripMs = Date.now() - editStart;
			}

			const health = await engine.health?.();
			console.log(
				`CAPACITY-MEASURE ${JSON.stringify({
					targetMiB,
					moduleCount,
					actualMiB: Number(actualMiB.toFixed(1)),
					bytes,
					documentSource,
					firstRows,
					rowPosts: docs.length,
					firstPaintMs: first.at - openStart,
					rowsSettledMs: last.at - readyAt,
					editRoundTripMs,
					rssBaselineMiB: Number((baselineRss / MiB).toFixed(1)),
					rssPeakMiB: Number((peakRss / MiB).toFixed(1)),
					rssAfterMiB: Number((process.memoryUsage().rss / MiB).toFixed(1)),
					engineMemoryMiB: health?.memoryBytes === undefined ? undefined : Number((health.memoryBytes / MiB).toFixed(1)),
				})}`
			);
			assert.ok(firstRows > 0, 'the provider rendered rows');
		} finally {
			clearInterval(sampler);
			(vscode.window as unknown as { showWarningMessage: typeof vscode.window.showWarningMessage }).showWarningMessage = realShowWarning;
			await config.update('largeFileLimitMB', undefined, vscode.ConfigurationTarget.Workspace);
			engine?.dispose();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});
