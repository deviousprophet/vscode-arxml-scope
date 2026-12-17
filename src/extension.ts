// The module 'vscode' contains the VS Code extensibility API
// Import the module and reference it with the alias vscode in your code below
import * as vscode from 'vscode';
import { registerCommands } from './commands';
import { DiffPanel } from './host/diffPanel';
import { setEcucRevealHandler } from './host/navigation';
import { ConditionValueStore } from './host/conditionValues';
import { EcucCustomEditorProvider, VIEW_TYPE } from './host/ecucCustomEditorProvider';
import { CompareSelectionStore } from './host/compareSelection';
import { IndexService } from './host/indexService';
import { ValidationService } from './host/validationService';
import { registerTextFeatures } from './host/textFeatures';
import { copyDirty } from './host/copyDirty';
import { GitRevisionContentProvider } from './host/gitRevision';
import { isSupportedPlatform, resolveEngine } from './host/engine/engineLoader';
import { registerEngineStatus } from './host/engineStatus';
import type { CoreEngine } from './host/engine/coreEngine';
import type { IndexStats } from './core/index/indexModel';

/**
 * The small surface the extension exposes to integration tests and cross-file
 * features. It is intentionally read-only except for `reindex`.
 */
export interface ArxmlScopeApi {
	indexStats(): IndexStats;
	statusBarText(): string;
	reindex(): Promise<void>;
}

// This method is called when your extension is activated
// Your extension is activated the very first time the command is executed
export async function activate(context: vscode.ExtensionContext): Promise<ArxmlScopeApi> {
	// Windows x64 and Linux x64 only: fail before any service, command or engine
	// starts. `resolveEngine` repeats the refusal for direct callers; this guard
	// runs first so no import-time work or partial registration happens.
	if (!isSupportedPlatform(process.platform, process.arch)) {
		throw new Error('ARXML Scope supports Windows x64 and Linux x64; macOS is not supported.');
	}
	// Resolve the required engine process before registering any service: a missing
	// binary or a protocol mismatch fails activation without partial registrations.
	let resolvedEngine: CoreEngine;
	try {
		resolvedEngine = await resolveEngine(context.extensionPath);
	} catch (error) {
		// One user-facing notification: VS Code already reports the activation
		// failure with this message. Internal detail goes to the output channel
		// instead of a second toast or the user-facing copy.
		logActivationFailure(context, error);
		throw error;
	}
	context.subscriptions.push({ dispose: () => resolvedEngine.dispose() });
	registerEngineStatus(context, resolvedEngine);

	// The engine owns the workspace index. It starts in the background so a large
	// workspace never delays activation.
	const bootLog = vscode.window.createOutputChannel('ARXML Scope Editor');
	context.subscriptions.push(bootLog);
	const indexService = new IndexService(resolvedEngine, {
		...(context.storageUri === undefined ? {} : { cacheDir: context.storageUri.fsPath }),
		log: (line) => bootLog.appendLine(line)
	});
	context.subscriptions.push(indexService);
	indexService.start();
	const validationService = new ValidationService(indexService);
	context.subscriptions.push({ dispose: () => validationService.dispose() });
	const validationLog = vscode.window.createOutputChannel('ARXML Scope Validation');
	context.subscriptions.push(validationLog);
	context.subscriptions.push(
		vscode.commands.registerCommand('vscode-arxml-scope.showValidationStatus', () => {
			const report = validationService.statusReport();
			validationLog.appendLine(report);
			validationLog.show(true);
			return report;
		})
	);
	registerTextFeatures(context, indexService, resolvedEngine);
	// One registry follows document edits and saves so the diff page and the
	// ECUC editor agree on which rows a merge copy left dirty.
	copyDirty.watch(context);
	context.subscriptions.push(
		vscode.workspace.registerTextDocumentContentProvider(
			GitRevisionContentProvider.scheme,
			new GitRevisionContentProvider()
		)
	);
	// The ECUC editor is the default `.arxml` editor at every size; the text editor
	// stays available through *Open With…*. The custom document owns the buffer, so
	// no TextDocument is created for the file.
	// Condition values are per-workspace state, never a file beside the ARXML.
	const ecucProvider = new EcucCustomEditorProvider(
		new ConditionValueStore(context.workspaceState),
		context.extensionUri,
		indexService,
		resolvedEngine,
		(uri) => indexService.markProjectionStable(uri),
		(line) => bootLog.appendLine(line)
	);
	context.subscriptions.push(
		vscode.window.registerCustomEditorProvider(VIEW_TYPE, ecucProvider, {
			webviewOptions: { retainContextWhenHidden: true },
		})
	);
	DiffPanel.setRevealTarget((uri, range) => ecucProvider.revealRange(uri, range));
	setEcucRevealHandler((uri, range) => ecucProvider.revealOpenOrLarge(uri, range));
	registerCommands(context, new CompareSelectionStore(), indexService, resolvedEngine);
	return {
		indexStats: () => indexService.stats(),
		statusBarText: () => indexService.statusText(),
		reindex: () => indexService.rebuild(),
	};
}

/**
 * Keeps internal activation detail out of the user-facing notification and in
 * one place the message can point at. The channel is created lazily, so a
 * successful activation never adds a panel.
 */
function logActivationFailure(context: vscode.ExtensionContext, error: unknown): void {
	const channel = vscode.window.createOutputChannel('ARXML Scope');
	context.subscriptions.push(channel);
	channel.appendLine(`[activate] engine start failed: ${errorDetail(error)}`);
	const cause = error instanceof Error ? error.cause : undefined;
	if (cause instanceof Error) {
		channel.appendLine(`[activate] cause: ${cause.message}`);
	}
	const stack = stackOf(error);
	if (stack !== undefined) {
		channel.appendLine(stack);
	}
}

/** The stack when the thrown value has one; anything thrown is still logged without it. */
function stackOf(error: unknown): string | undefined {
	if (!(error instanceof Error)) {
		return undefined;
	}
	return error.stack;
}

/** The error's message when it has one; anything thrown is still logged. */
function errorDetail(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

// This method is called when your extension is deactivated
export function deactivate() {}
