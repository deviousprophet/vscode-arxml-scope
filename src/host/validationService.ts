/**
 * Publishes ECUC validation diagnostics to the Problems panel and the text
 * editor. The rule engine is pure; this module owns only VS Code effects.
 */
import * as vscode from 'vscode';
import type { FileIndex } from '../core/index/indexModel';
import { createWorkspaceView } from '../core/index/workspaceView';
import type { IndexSubscription } from '../core/index/workspaceView';
import { positionAt } from '../core/validation/position';
import { DEFAULT_SEVERITIES, normalizeSeverities } from '../core/validation/types';
import type { CrossFileMode, DiagnosticRelated, EcucDiagnostic, SeveritySettings } from '../core/validation/types';
import { validateWorkspaceSlices } from '../core/validation/validate';
import type { ValidationBudget } from '../core/validation/validate';
import { crossFileRulesSetting, IndexService } from './indexService';

const DEBOUNCE_MS = 400;
const IDLE_WAIT_MS = 5000;
const PROGRESS_MS = 500;
const DEFAULT_TIME_BUDGET_MS = 60_000;

/** The wall-clock budget; `0` is an explicit opt-out (unlimited). */
function timeBudgetMs(): number {
	const raw = vscode.workspace
		.getConfiguration('arxmlScope.validation')
		.get<number>('timeBudgetMs', DEFAULT_TIME_BUDGET_MS);
	if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
		return DEFAULT_TIME_BUDGET_MS;
	}
	return Math.floor(raw);
}

function formatDuration(ms: number): string {
	return ms < 1000 ? `${Math.max(0, Math.round(ms))}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function errorDetail(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Demand files first, then the rest, each in their original order. */
function orderFilesDemandFirst(files: readonly FileIndex[], demand: ReadonlySet<string>): FileIndex[] {
	if (demand.size === 0) {return [...files];}
	const first: FileIndex[] = [];
	const rest: FileIndex[] = [];
	for (const file of files) {
		(demand.has(file.uri) ? first : rest).push(file);
	}
	return [...first, ...rest];
}

/** Demand-file diagnostics first, then the rest, stable within each group. */
function orderDiagnosticsDemandFirst(
	diagnostics: readonly EcucDiagnostic[],
	demand: ReadonlySet<string>
): EcucDiagnostic[] {
	if (demand.size === 0) {return [...diagnostics];}
	const first: EcucDiagnostic[] = [];
	const rest: EcucDiagnostic[] = [];
	for (const diagnostic of diagnostics) {
		(demand.has(diagnostic.file) ? first : rest).push(diagnostic);
	}
	return [...first, ...rest];
}

function resultTooltip(last: ValidationPass, passes: number, deferredPasses: number): string {
	const noun = last.diagnostics === 1 ? 'problem' : 'problems';
	const parts = [
		`${last.outcome}`,
		`${last.diagnostics} ${noun}`,
		formatDuration(last.durationMs),
		`passes ${passes}`,
		`deferred ${last.deferred === true ? 'yes' : 'no'}`,
		`deferredPasses ${deferredPasses}`
	];
	if (last.note !== undefined) {
		parts.push(last.note);
	}
	if (last.error !== undefined) {
		parts.push(last.error);
	}
	return parts.join(' · ');
}

/** `index busy` / budget notes for a pass that did not finish cleanly. */
function passNote(synced: boolean, incomplete: boolean): string | undefined {
	const notes: string[] = [];
	if (!synced) {
		notes.push('index busy');
	}
	if (incomplete) {
		notes.push('stopped at the time budget');
	}
	return notes.join('; ') || undefined;
}

function samePassIdentity(left: PassIdentity, right: PassIdentity): boolean {
	return left.revision === right.revision && left.config === right.config;
}

function deadlineFor(startedAt: number): number | undefined {
	const budgetMs = timeBudgetMs();
	return budgetMs === 0 ? undefined : startedAt + budgetMs;
}

function disabledPass(): ValidationPass {
	return { outcome: 'disabled', durationMs: 0, diagnostics: 0, files: 0, elements: 0, references: 0 };
}

function publishedPass(result: PassResult, startedAt: number, synced: boolean): ValidationPass {
	return {
		outcome: result.incomplete ? 'incomplete' : 'published',
		durationMs: Date.now() - startedAt,
		diagnostics: result.diagnostics.length,
		files: result.files,
		elements: result.elements,
		references: result.references,
		note: passNote(synced, result.incomplete),
	};
}

function failedPass(startedAt: number, error: unknown): ValidationPass {
	return {
		outcome: 'failed',
		durationMs: Date.now() - startedAt,
		diagnostics: 0,
		files: 0,
		elements: 0,
		references: 0,
		error: errorDetail(error),
	};
}

function deferredPass(startedAt: number): ValidationPass {
	return {
		outcome: 'incomplete',
		durationMs: Date.now() - startedAt,
		diagnostics: 0,
		files: 0,
		elements: 0,
		references: 0,
		note: 'waiting for index',
		deferred: true,
	};
}

function problemStatus(count: number): string {
	const noun = count === 1 ? 'problem' : 'problems';
	return `$(warning) ARXML Scope: ${count} ${noun}`;
}

/** The result line for a finished pass, or `undefined` when the status should hide. */
function resultStatus(last: ValidationPass): string | undefined {
	if (last.diagnostics > 0) {
		return problemStatus(last.diagnostics);
	}
	if (last.outcome === 'failed') {
		return '$(error) ARXML Scope: validation failed';
	}
	if (last.deferred) {
		return '$(warning) ARXML Scope: waiting for index';
	}
	if (last.outcome === 'incomplete') {
		return '$(warning) ARXML Scope: validation incomplete';
	}
	return undefined;
}

/** The `Show Validation Status` lines for one recorded pass. */
function passLines(last: ValidationPass): string[] {
	const lines = [
		`last outcome: ${last.outcome}`,
		`files: ${last.files}`,
		`elements: ${last.elements}`,
		`references: ${last.references}`,
		`diagnostics: ${last.diagnostics}`,
		`elapsed: ${formatDuration(last.durationMs)}`,
	];
	if (last.note !== undefined) {
		lines.push(`note: ${last.note}`);
	}
	if (last.error !== undefined) {
		lines.push(`last error: ${last.error}`);
	}
	return lines;
}

function validationEnabled(): boolean {
	return vscode.workspace.getConfiguration('arxmlScope.validation').get<boolean>('enabled', true);
}

function validationSeverities(): SeveritySettings {
	const raw = vscode.workspace.getConfiguration('arxmlScope.validation').get<unknown>('severities', DEFAULT_SEVERITIES);
	return normalizeSeverities(raw);
}

function validationCaps(): { perFile: number; total: number } {
	const config = vscode.workspace.getConfiguration('arxmlScope.validation');
	const perFile = config.get<number>('maxDiagnosticsPerFile', 500);
	const total = config.get<number>('maxDiagnostics', 5000);
	return {
		perFile: nonNegativeCount(perFile, 500),
		total: nonNegativeCount(total, 5000),
	};
}

/** A finite, non-negative integer, or the fallback for a missing/negative setting. */
function nonNegativeCount(value: number, fallback: number): number {
	if (!Number.isFinite(value) || value < 0) {
		return fallback;
	}
	return Math.floor(value);
}

/** The cross-file rule mode; `auto` needs at least one indexed definition. */
function crossFileRules(): CrossFileMode {
	return crossFileRulesSetting();
}

function toSeverity(level: string): vscode.DiagnosticSeverity {
	switch (level) {
		case 'error':
			return vscode.DiagnosticSeverity.Error;
		case 'warning':
			return vscode.DiagnosticSeverity.Warning;
		default:
			return vscode.DiagnosticSeverity.Information;
	}
}

/** One publication pass: per-file diagnostics plus the capped-away counts. */
interface DiagnosticBatch {
	byFile: Map<string, vscode.Diagnostic[]>;
	hidden: Map<string, number>;
	total: number;
}

function createBatch(): DiagnosticBatch {
	return { byFile: new Map(), hidden: new Map(), total: 0 };
}

/** True once the per-file or the total cap would drop this diagnostic. */
function isCappedOut(
	batch: DiagnosticBatch,
	file: string,
	caps: { perFile: number; total: number }
): boolean {
	return isFileCapped(batch, file, caps.perFile) || isTotalCapped(batch, caps.total);
}

function isFileCapped(batch: DiagnosticBatch, file: string, perFile: number): boolean {
	if (perFile === 0) {
		return false;
	}
	return fileDiagnosticCount(batch, file) >= perFile;
}

function fileDiagnosticCount(batch: DiagnosticBatch, file: string): number {
	return (batch.byFile.get(file)?.length ?? 0) + (batch.hidden.get(file) ?? 0);
}

function isTotalCapped(batch: DiagnosticBatch, total: number): boolean {
	return total > 0 && batch.total >= total;
}

/** Appends one diagnostic, creating the per-file list on first use. */
function pushDiagnostic(byFile: Map<string, vscode.Diagnostic[]>, file: string, item: vscode.Diagnostic): void {
	const list = byFile.get(file);
	if (list === undefined) {
		byFile.set(file, [item]);
	} else {
		list.push(item);
	}
}

/** `N additional problem(s) …` wording for the hidden-count summary. */
function hiddenSummaryText(count: number): string {
	return `${count} additional problem${count === 1 ? '' : 's'} in this file were hidden by the diagnostic limit.`;
}

type PassOutcome = 'published' | 'incomplete' | 'failed' | 'disabled';

/** The terminal record of the last completed pass. */
interface ValidationPass {
	outcome: PassOutcome;
	durationMs: number;
	diagnostics: number;
	files: number;
	elements: number;
	references: number;
	/** Why the pass stopped short, e.g. `index busy` or the time budget. */
	note?: string;
	/** The pass deferred because the engine index was still building. */
	deferred?: boolean;
	error?: string;
}

interface PassIdentity {
	revision: number | undefined;
	config: string;
}

interface PassResult extends PassCounts {
	diagnostics: EcucDiagnostic[];
	incomplete: boolean;
}

/** The stable counts shared by every `PassResult` shape. */
interface PassCounts {
	files: number;
	elements: number;
	references: number;
}

export class ValidationService implements vscode.Disposable {
	private readonly collection = vscode.languages.createDiagnosticCollection('arxmlScope');
	private readonly status: vscode.StatusBarItem;
	private readonly subscription: IndexSubscription;
	private readonly configuration: vscode.Disposable;
	private timer?: ReturnType<typeof setTimeout>;
	/** The one in-flight pass. The validating status is visible exactly while set. */
	private running = false;
	/** A rerun was requested while a pass was running. */
	private dirty = false;
	private last?: ValidationPass;
	private runsSinceActivation = 0;
	private deferredPasses = 0;
	/** Identity of the last complete pass; incomplete/failed passes never settle it. */
	private settled?: PassIdentity;
	/** Line starts from the validation snapshot, so ranges never query the live index. */
	private lineStarts = new Map<string, readonly number[] | undefined>();
	/** Publication order of the last pass, for the demand-order test. */
	private publishedOrder: string[] = [];

	constructor(private readonly index: IndexService) {
		this.status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 99);
		this.subscription = index.subscribe(() => this.request());
		this.configuration = vscode.workspace.onDidChangeConfiguration((event) => {
			if (event.affectsConfiguration('arxmlScope.validation')) {
				this.request();
			}
		});
		this.request();
	}

	/** True while the validating spinner is legitimately up (a pass is running). */
	get isRunning(): boolean {
		return this.running;
	}

	get lastPass(): ValidationPass | undefined {
		return this.last;
	}

	statusText(): string {
		return this.status.text;
	}

	/** The published diagnostics for one file; used by the lifecycle tests. */
	diagnosticsFor(uri: string): readonly vscode.Diagnostic[] {
		return this.collection.get(vscode.Uri.parse(uri)) ?? [];
	}

	/** Files in the order their diagnostics were published in the last pass. */
	lastPublishedFiles(): readonly string[] {
		return this.publishedOrder;
	}

	/** The `Show Validation Status` payload: state, counts, last outcome and error. */
	statusReport(): string {
		const lines = [
			`state: ${this.running ? 'validating' : 'idle'}`,
			`runsSinceActivation: ${this.runsSinceActivation}`,
			`deferredPasses: ${this.deferredPasses}`,
		];
		const last = this.last;
		return last === undefined
			? [...lines, 'last outcome: none'].join('\n')
			: [...lines, ...passLines(last)].join('\n');
	}

	/** The identity a complete pass settles for: index revision plus validation settings. */
	private passIdentity(): PassIdentity {
		return {
			revision: this.index.revision,
			config: JSON.stringify([
				validationEnabled(),
				validationSeverities(),
				validationCaps(),
				timeBudgetMs(),
				crossFileRules()
			])
		};
	}

	private request(): void {
		const identity = this.passIdentity();
		if (!this.running && this.settled !== undefined && samePassIdentity(this.settled, identity)) {
			return;
		}
		this.dirty = true;
		if (this.running) {
			return;
		}
		this.schedule();
	}

	private schedule(): void {
		if (this.timer !== undefined) {
			clearTimeout(this.timer);
		}
		this.timer = setTimeout(() => {
			this.timer = undefined;
			void this.loop();
		}, DEBOUNCE_MS);
	}

	/** One status lifetime per drain: a notification storm collapses to one pass + one rerun. */
	private async loop(): Promise<void> {
		this.running = true;
		this.showSpinner();
		try {
			do {
				this.dirty = false;
				await this.pass();
			} while (this.dirty);
		} finally {
			this.settle();
		}
	}

	private async pass(): Promise<void> {
		const startedAt = Date.now();
		this.runsSinceActivation++;
		const identity = this.passIdentity();
		if (!validationEnabled()) {
			this.collection.clear();
			this.last = disabledPass();
			this.settled = identity;
			return;
		}
		try {
			const files = await this.snapshot();
			if (files === undefined) {
				this.deferredPasses++;
				this.last = deferredPass(startedAt);
				return;
			}
			const result = await this.advanceSlices(files, startedAt, deadlineFor(startedAt));
			this.publish(result.diagnostics);
			this.last = publishedPass(result, startedAt, true);
			if (!result.incomplete) {
				this.settled = identity;
			}
		} catch (error) {
			// No result to publish: keep the previous diagnostics collection in place.
			this.last = failedPass(startedAt, error);
		}
	}

	/** Do not race the index: a busy build defers the pass without queueing a snapshot. */
	private async snapshot(): Promise<readonly FileIndex[] | undefined> {
		if (this.index.rebuildIncomplete) {
			return undefined;
		}
		const synced = await this.index.whenEngineIndexSynced({ timeoutMs: IDLE_WAIT_MS });
		if (!synced || this.index.rebuildIncomplete) {
			return undefined;
		}
		return this.index.snapshotAsync();
	}

	/** The only place that takes the validating status down. */
	private settle(): void {
		this.running = false;
		const last = this.last;
		const text = last === undefined ? undefined : resultStatus(last);
		if (last === undefined || text === undefined) {
			this.hideStatus();
			return;
		}
		this.showResult(text, resultTooltip(last, this.runsSinceActivation, this.deferredPasses));
	}

	private showSpinner(): void {
		this.status.text = '$(sync~spin) ARXML Scope: validating…';
		this.status.tooltip = 'waiting for the engine index';
		this.status.show();
	}

	private showResult(text: string, tooltip: string): void {
		this.status.text = text;
		this.status.tooltip = tooltip;
		this.status.show();
	}

	private hideStatus(): void {
		this.status.text = '';
		this.status.tooltip = undefined;
		this.status.hide();
	}

	private updateProgress(files: number, elements: number, elapsedMs: number): void {
		if (this.running) {
			this.status.tooltip = `${files} files · ${elements} elements · ${formatDuration(elapsedMs)}`;
		}
	}

	private async advanceSlices(
		files: readonly FileIndex[],
		startedAt: number,
		deadline: number | undefined
	): Promise<PassResult> {
		const ordered = orderFilesDemandFirst(files, this.index.demandSet());
		const snapshot = createWorkspaceView(ordered);
		this.lineStarts = new Map(ordered.map((file: FileIndex) => [file.uri, file.lineStarts]));
		const elements = files.reduce((count, file) => count + file.elements.length, 0);
		const references = files.reduce((count, file) => count + file.references.length, 0);
		const budget: ValidationBudget = {
			expired: () => deadline !== undefined && Date.now() >= deadline,
			partial: [],
		};
		const iterator = validateWorkspaceSlices(snapshot, validationSeverities(), crossFileRules(), budget);
		const counts = { files: files.length, elements, references };
		return this.drainSlices(iterator, budget, counts, startedAt);
	}

	/** Runs the rule iterator, yielding between slices and honouring the budget. */
	private async drainSlices(
		iterator: Generator<void, EcucDiagnostic[], void>,
		budget: ValidationBudget,
		counts: PassCounts,
		startedAt: number
	): Promise<PassResult> {
		let lastProgress = 0;
		for (;;) {
			const step = iterator.next();
			if (step.done) {
				return { diagnostics: step.value, incomplete: budget.stopped === true, ...counts };
			}
			lastProgress = this.afterSlice(lastProgress, counts, startedAt);
			await new Promise<void>((resolve) => setImmediate(resolve));
			if (budget.expired()) {
				return { diagnostics: budget.partial, incomplete: true, ...counts };
			}
		}
	}

	/** Refreshes the progress tooltip at most every `PROGRESS_MS`. */
	private afterSlice(lastProgress: number, counts: PassCounts, startedAt: number): number {
		const now = Date.now();
		if (now - lastProgress < PROGRESS_MS) {
			return lastProgress;
		}
		this.updateProgress(counts.files, counts.elements, now - startedAt);
		return now;
	}

	private publish(diagnostics: readonly EcucDiagnostic[]): void {
		const batch = createBatch();
		const caps = validationCaps();
		const ordered = orderDiagnosticsDemandFirst(diagnostics, this.index.demandSet());
		for (const diagnostic of ordered) {
			this.addDiagnostic(batch, diagnostic, caps);
		}
		this.addHiddenSummaries(batch);
		this.publishedOrder = [...batch.byFile.keys()];
		this.collection.clear();
		for (const [uri, list] of batch.byFile) {
			this.collection.set(vscode.Uri.parse(uri), list);
		}
	}

	private addDiagnostic(batch: DiagnosticBatch, diagnostic: EcucDiagnostic, caps: { perFile: number; total: number }): void {
		if (isCappedOut(batch, diagnostic.file, caps)) {
			batch.hidden.set(diagnostic.file, (batch.hidden.get(diagnostic.file) ?? 0) + 1);
			return;
		}
		pushDiagnostic(batch.byFile, diagnostic.file, this.diagnosticItem(diagnostic));
		batch.total++;
	}

	private diagnosticItem(diagnostic: EcucDiagnostic): vscode.Diagnostic {
		const item = new vscode.Diagnostic(
			this.diagnosticRange(diagnostic),
			diagnostic.message,
			toSeverity(diagnostic.severity)
		);
		item.code = diagnostic.rule;
		item.source = 'ARXML Scope';
		if (diagnostic.related !== undefined && diagnostic.related.length > 0) {
			item.relatedInformation = diagnostic.related.map((related) => this.relatedInformation(related));
		}
		return item;
	}

	private diagnosticRange(diagnostic: EcucDiagnostic): vscode.Range {
		const lineStarts = this.lineStarts.get(diagnostic.file);
		const start = positionAt(lineStarts, diagnostic.range.start);
		const end = positionAt(lineStarts, diagnostic.range.end);
		return new vscode.Range(start.line, start.character, end.line, end.character);
	}

	private relatedInformation(related: DiagnosticRelated): vscode.DiagnosticRelatedInformation {
		const relatedStarts = this.lineStarts.get(related.file);
		const relatedStart = positionAt(relatedStarts, related.range.start);
		const relatedEnd = positionAt(relatedStarts, related.range.end);
		return new vscode.DiagnosticRelatedInformation(
			new vscode.Location(
				vscode.Uri.parse(related.file),
				new vscode.Range(relatedStart.line, relatedStart.character, relatedEnd.line, relatedEnd.character)
			),
			related.message
		);
	}

	/** One informational summary per file that lost diagnostics to a cap. */
	private addHiddenSummaries(batch: DiagnosticBatch): void {
		for (const [file, count] of batch.hidden) {
			const summary = this.hiddenSummary(file, count);
			pushDiagnostic(batch.byFile, file, summary);
		}
	}

	private hiddenSummary(file: string, count: number): vscode.Diagnostic {
		const point = positionAt(this.lineStarts.get(file), 0);
		const summary = new vscode.Diagnostic(
			new vscode.Range(point.line, point.character, point.line, point.character),
			hiddenSummaryText(count),
			vscode.DiagnosticSeverity.Information
		);
		summary.code = 'diagnosticCap';
		summary.source = 'ARXML Scope';
		return summary;
	}

	dispose(): void {
		if (this.timer !== undefined) {
			clearTimeout(this.timer);
		}
		this.subscription.dispose();
		this.configuration.dispose();
		this.collection.dispose();
		this.status.dispose();
	}
}
