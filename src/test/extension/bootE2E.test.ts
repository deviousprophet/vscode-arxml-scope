/**
 * End-to-end boot of the real ECUC editor and diff pages in a VS Code webview.
 *
 * The unit suites (`bootWatchdog.test.ts`, `bootWatchdogPhases.test.ts`) pin the
 * watchdog timer itself. This suite drives the real provider and the real diff
 * panel through a genuine `vscode.WebviewPanel`, so the bundled page scripts,
 * Monaco worker and host handshake run in the extension host. The stub panel in
 * `editing.test.ts` cannot prove any of that.
 *
 * The only test seam is a probe script injected into the generated HTML through
 * the panel proxy. It counts `acquireVsCodeApi()` calls (the page must acquire
 * the VS Code API exactly once per document) and can delay the worker fetch or
 * withhold the boot signal so the host watchdog is exercised without waiting on
 * a broken bundle.
 */
import * as assert from 'assert';
import * as vscode from 'vscode';
import { DiffPanel } from '../../host/diffPanel';
import { EcucEditorProvider } from '../../host/ecucEditorProvider';
import { resolveEngine } from '../../host/engine/engineLoader';
import type { CoreEngine } from '../../host/engine/coreEngine';
import { fixtureUri, repoRoot, sleep } from './testUtils';

interface PageMessage {
	type?: string;
	document?: { rows?: unknown[] };
	[key: string]: unknown;
}

interface BootHarness {
	panel: vscode.WebviewPanel;
	/** Messages the page posted to the host. */
	inbound: PageMessage[];
	/** Messages the host posted to the page. */
	outbound: PageMessage[];
	htmlAssignments: number;
	dispose(): void;
}

interface ProbeOptions {
	/** Delay the first worker fetch by this many ms (below the 3s fetch bound). */
	slowWorkerMs?: number;
	/** Withhold bootStarted/ready so the host watchdog fires. */
	silentBoot?: boolean;
}

function rowsOf(message: PageMessage): number {
	const rows = message.document?.rows;
	return Array.isArray(rows) ? rows.length : 0;
}

function requireExtensionUri(): vscode.Uri {
	const extension = vscode.extensions.getExtension('deviousprophet.vscode-arxml-scope');
	assert.ok(extension, 'the extension contribution is present');
	return extension.extensionUri;
}

function probeScript(nonce: string, options: ProbeOptions): string {
	const delay = options.slowWorkerMs ?? 0;
	return `<script nonce="${nonce}">
(function () {
  var slowWorkerMs = ${delay};
  var workerMeta = document.querySelector('meta[name="arxml-worker-uri"]');
  var workerUri = workerMeta ? workerMeta.getAttribute('content') : '';
  if (slowWorkerMs > 0 && workerUri) {
    var realFetch = window.fetch;
    var delayed = false;
    window.fetch = function (input, init) {
      var url = typeof input === 'string' ? input : (input && input.url);
      if (!delayed && url === workerUri) {
        delayed = true;
        return new Promise(function (resolve) { setTimeout(resolve, slowWorkerMs); })
          .then(function () { return realFetch.call(window, input, init); });
      }
      return realFetch.call(window, input, init);
    };
  }
  // The page must acquire the VS Code API exactly once per document. A second
  // acquire would throw in VS Code's own singleton; make it explicit here so a
  // regression fails the boot handshake instead of silently reusing a stale API.
  var realAcquire = window.acquireVsCodeApi;
  var acquires = 0;
  window.acquireVsCodeApi = function () {
    acquires += 1;
    if (acquires > 1) {
      throw new Error('the page acquired the VS Code API twice');
    }
    return realAcquire.apply(window, arguments);
  };
})();
</script>`;
}

/**
 * Insert the probe before the bundled page script, keeping the CSP nonce. A
 * silent boot (watchdog test) removes that script from the first page so the
 * host really sees a page that never reports in.
 */
/** Drop the page's own boot script, leaving a page that never reports in. */
function withoutBootScript(shell: string): string {
	const start = shell.lastIndexOf('<script');
	const end = start < 0 ? -1 : shell.indexOf('</script>', start);
	if (start < 0 || end < 0) {
		return shell;
	}
	return shell.slice(0, start) + shell.slice(end + '</script>'.length);
}

function probeInsertionPoint(shell: string): number {
	const script = shell.lastIndexOf('<script');
	return script >= 0 ? script : shell.lastIndexOf('</body>');
}

function probeNonce(html: string): string | undefined {
	return /nonce="([^"]+)"/.exec(html)?.[1];
}

function withProbe(html: string, options: ProbeOptions): string {
	const nonce = probeNonce(html);
	if (nonce === undefined) {
		return html;
	}
	let shell = html;
	if (options.silentBoot === true) {
		shell = withoutBootScript(shell);
	}
	const point = probeInsertionPoint(shell);
	if (point < 0) {
		return html;
	}
	return shell.slice(0, point) + probeScript(nonce, options) + shell.slice(point);
}

/**
 * A real `WebviewPanel` seen through a proxy. The page still runs in VS Code;
 * the proxy only records the host/page message traffic and can rewrite the html
 * just before VS Code loads it.
 */
function recordPanel(
	real: vscode.WebviewPanel,
	probe: (html: string, assignment: number) => string
): BootHarness {
	const inbound: PageMessage[] = [];
	const outbound: PageMessage[] = [];
	let htmlAssignments = 0;
	const inboundDisposable = real.webview.onDidReceiveMessage((message: unknown) => {
		inbound.push(message as PageMessage);
	});
	const realWebview = real.webview;
	const webview = new Proxy(realWebview, {
		get(target, property) {
			if (property === 'postMessage') {
				return (message: unknown) => {
					outbound.push(message as PageMessage);
					return target.postMessage(message);
				};
			}
			const value = Reflect.get(target, property, target) as unknown;
			return typeof value === 'function' ? value.bind(target) : value;
		},
		set(target, property, value) {
			if (property === 'html') {
				htmlAssignments += 1;
				(target as unknown as { html: string }).html = probe(String(value), htmlAssignments);
				return true;
			}
			return Reflect.set(target, property, value, target);
		}
	});
	const panel = new Proxy(real, {
		get(target, property) {
			if (property === 'webview') {
				return webview;
			}
			const value = Reflect.get(target, property, target) as unknown;
			return typeof value === 'function' ? value.bind(target) : value;
		},
		set(target, property, value) {
			return Reflect.set(target, property, value, target);
		}
	});
	return {
		panel,
		inbound,
		outbound,
		get htmlAssignments() {
			return htmlAssignments;
		},
		dispose() {
			inboundDisposable.dispose();
			real.dispose();
		}
	};
}

function createEditorPanel(probe: (html: string, assignment: number) => string): BootHarness {
	const real = vscode.window.createWebviewPanel(
		'vscode-arxml-scope.bootTest',
		'ECUC boot test',
		vscode.ViewColumn.Active,
		{ enableScripts: true, localResourceRoots: [requireExtensionUri()] }
	);
	return recordPanel(real, probe);
}

async function waitFor(what: string, predicate: () => boolean, timeoutMs = 20_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) {
			return;
		}
		await sleep(25);
	}
	assert.fail(`timed out waiting for ${what}`);
}

async function waitForEditorBoot(harness: BootHarness): Promise<void> {
	await waitFor(
		'the editor page to report ready',
		() => harness.inbound.some((message) => message.type === 'ready')
	);
	await waitFor(
		'the first document rows',
		() => harness.outbound.some((message) => message.type === 'document' && rowsOf(message) > 0)
	);
}

async function waitForDiffBoot(harness: BootHarness): Promise<void> {
	await waitFor(
		'the diff page to report ready',
		() => harness.inbound.some((message) => message.type === 'ready')
	);
	await waitFor(
		'the first diff rows',
		() => harness.outbound.some((message) => message.type === 'document' && rowsOf(message) > 0)
	);
}

type WarningFunction = typeof vscode.window.showWarningMessage;
type CreatePanelFunction = typeof vscode.window.createWebviewPanel;

const registerBootSuite = process.env.ARXML_BOOT_E2E === '1' ? suite : suite.skip;
// The full unit suite is load-sensitive; the release/CI gate runs this suite
// separately with ARXML_BOOT_E2E=1 --grep "boot end-to-end".
registerBootSuite('boot end-to-end (editor and diff)', function () {
	// The watchdog is a 10s product timeout; one test waits for it on purpose.
	this.timeout(30_000);

	let engine: CoreEngine | undefined;
	let savedWarning: WarningFunction | undefined;
	const warnings: string[] = [];

	suiteSetup(async function () {
		this.timeout(30_000);
		engine = await resolveEngine(repoRoot);
	});

	suiteTeardown(() => {
		engine?.dispose();
		engine = undefined;
	});

	setup(() => {
		warnings.length = 0;
		savedWarning ??= vscode.window.showWarningMessage;
		(vscode.window as unknown as Record<string, unknown>).showWarningMessage = (
			message: string,
			...items: string[]
		) => {
			warnings.push(String(message));
			// The watchdog offers "Reload Editor"; the test recovers through it.
			if (items.includes('Reload Editor')) {
				return Promise.resolve('Reload Editor');
			}
			return Promise.resolve(undefined);
		};
	});

	teardown(() => {
		if (savedWarning !== undefined) {
			(vscode.window as unknown as Record<string, unknown>).showWarningMessage = savedWarning;
		}
	});

	test('AC1: the real editor page boots cold and pushes the first rows', async () => {
		const harness = createEditorPanel((html) => withProbe(html, {}));
		try {
			const document = await vscode.workspace.openTextDocument(fixtureUri('editor/render.arxml'));
			const provider = new EcucEditorProvider();
			provider.resolveCustomTextEditor(
				document,
				harness.panel,
				new vscode.CancellationTokenSource().token
			);
			await waitForEditorBoot(harness);
			assert.strictEqual(harness.htmlAssignments, 1, 'the cold page loaded once');
			assert.deepStrictEqual(warnings, [], 'a booting page never warns');
		} finally {
			harness.dispose();
		}
	});

	test('AC2: the editor page still boots with a bounded slow Monaco worker', async () => {
		const harness = createEditorPanel((html) => withProbe(html, { slowWorkerMs: 1_500 }));
		const started = Date.now();
		try {
			const document = await vscode.workspace.openTextDocument(fixtureUri('editor/render.arxml'));
			const provider = new EcucEditorProvider();
			provider.resolveCustomTextEditor(
				document,
				harness.panel,
				new vscode.CancellationTokenSource().token
			);
			// The page waits for the delayed worker, then finishes the same handshake.
			await waitForEditorBoot(harness);
			assert.ok(
				Date.now() - started >= 1_400,
				'the boot really passed through the delayed worker'
			);
			assert.deepStrictEqual(warnings, [], 'a slow worker is still a booting page');
		} finally {
			harness.dispose();
		}
	});

	test('AC3: the real diff page boots cold and pushes the first rows', async () => {
		assert.ok(engine, 'the engine is running');
		let harness: BootHarness | undefined;
		const originalCreate = vscode.window.createWebviewPanel;
		const createPanel = originalCreate as unknown as CreatePanelFunction;
		const createRealPanel = originalCreate as unknown as (...args: unknown[]) => vscode.WebviewPanel;
		(vscode.window as unknown as Record<string, unknown>).createWebviewPanel = (
			...args: unknown[]
		) => {
			const real = createRealPanel(...args);
			harness = recordPanel(real, (html) => withProbe(html, {}));
			return harness.panel;
		};
		try {
			const context = { extensionUri: requireExtensionUri() } as unknown as vscode.ExtensionContext;
			const shown = await DiffPanel.open(
				context,
				fixtureUri('diff/left.arxml'),
				fixtureUri('diff/right.arxml'),
				engine
			);
			assert.strictEqual(shown, true, 'the diff panel opened');
			assert.ok(harness, 'the diff panel was created through VS Code');
			await waitForDiffBoot(harness);
			assert.deepStrictEqual(warnings, [], 'a booting diff page never warns');
		} finally {
			(vscode.window as unknown as Record<string, unknown>).createWebviewPanel = createPanel;
			harness?.dispose();
		}
	});

	test('AC4: a silent page warns, then Reload boots it without acquiring the API twice', async () => {
		const harness = createEditorPanel((html, assignment) =>
			withProbe(html, { silentBoot: assignment === 1 })
		);
		try {
			const document = await vscode.workspace.openTextDocument(fixtureUri('editor/render.arxml'));
			const provider = new EcucEditorProvider();
			provider.resolveCustomTextEditor(
				document,
				harness.panel,
				new vscode.CancellationTokenSource().token
			);
			await waitFor(
				'the boot watchdog warning',
				() => warnings.some((message) => message.includes('did not start')),
				15_000
			);
			assert.strictEqual(
				harness.inbound.filter((message) => message.type === 'ready').length,
				0,
				'the first page never reported ready'
			);
			// Reload reassigns the html; the second page is the healthy boot.
			await waitForEditorBoot(harness);
			assert.strictEqual(harness.htmlAssignments, 2, 'Reload loaded the page again');
			assert.deepStrictEqual(
				warnings.filter((message) => message.includes('did not start')).length,
				1,
				'the watchdog warned once'
			);
		} finally {
			harness.dispose();
		}
	});
});

