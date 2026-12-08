/**
 * Text-editor providers for ARXML: symbols, definition, references, links and
 * hover. The engine owns the text scan and the reference answers; this file
 * adapts them to the VS Code provider types.
 */
import * as vscode from 'vscode';
import { positionAt } from '../core/validation/position';
import { IndexService, indexSettings, isIndexableUri } from './indexService';
import type {
	CoreEngine,
	EngineTextElement,
	EngineTextHover,
	EngineTextLink,
	EngineTextSymbol,
	EngineTextToken,
	EngineTextTokenAnswer,
} from './engine/coreEngine';
import type { Range } from '../core/ecuc/model';
import type { FileIndex, IndexDefinition, IndexElement } from '../core/index/indexModel';

interface CachedText {
	version: number;
	ecuc: boolean;
	oversized?: boolean;
}

const SELECTOR: vscode.DocumentSelector = [{ pattern: '**/*.arxml' }];

class TextFeatures
	implements
		vscode.DocumentSymbolProvider,
		vscode.DefinitionProvider,
		vscode.ReferenceProvider,
		vscode.DocumentLinkProvider,
		vscode.HoverProvider
{
	private readonly cache = new Map<string, CachedText>();
	/** One in-flight open per `uri@version`, so concurrent providers share a parse. */
	private readonly opening = new Map<string, Promise<CachedText | undefined>>();
	private loggedFailure = false;

	constructor(
		private readonly index: IndexService,
		private readonly engine: CoreEngine
	) {}

	async provideDocumentSymbols(document: vscode.TextDocument): Promise<vscode.DocumentSymbol[]> {
		const state = await this.ready(document);
		if (state === undefined) {
			return [];
		}
		if (!state.ecuc) {
			return this.fileSymbols(document);
		}
		const symbols = await this.ask(
			() => this.engine.textSymbols(document.uri.toString(), state.version),
			null
		);
		return this.toSymbols(document, symbols);
	}

	private toSymbols(
		document: vscode.TextDocument,
		symbols: EngineTextSymbol[] | null
	): vscode.DocumentSymbol[] {
		return symbols === null ? [] : symbols.map((symbol) => this.toSymbol(document, symbol));
	}

	private async fileSymbols(document: vscode.TextDocument): Promise<vscode.DocumentSymbol[]> {
		const file = await this.fileIndex(document);
		return file.definitions.map((definition) => this.definitionSymbol(document, definition));
	}

	private definitionSymbol(
		document: vscode.TextDocument,
		definition: IndexDefinition
	): vscode.DocumentSymbol {
		const range = this.range(document, definition.range);
		return new vscode.DocumentSymbol(
			definition.shortName,
			definition.path,
			symbolKindFor(definition.kind),
			range,
			range
		);
	}

	async provideDefinition(
		document: vscode.TextDocument,
		position: vscode.Position
	): Promise<vscode.Location | vscode.Location[] | undefined> {
		const state = await this.ready(document);
		if (state === undefined || !state.ecuc) {
			return undefined;
		}
		const token = await this.tokenAt(document, position, state.version);
		if (token === undefined) {
			return undefined;
		}
		return this.tokenLocation(document, token);
	}

	private async tokenLocation(
		document: vscode.TextDocument,
		token: EngineTextToken
	): Promise<vscode.Location | vscode.Location[] | undefined> {
		return token.kind === 'definition'
			? this.definitionLocation(token.rawPath)
			: this.targetLocations(document, token);
	}

	private async definitionLocation(rawPath: string): Promise<vscode.Location | undefined> {
		const definition = await this.index.definitionEntryAsync(rawPath);
		return definition === undefined
			? undefined
			: new vscode.Location(vscode.Uri.parse(definition.file), this.rangeFor(definition.file, definition.range));
	}

	private async targetLocations(
		document: vscode.TextDocument,
		token: EngineTextToken
	): Promise<vscode.Location | vscode.Location[] | undefined> {
		const resolution = await this.index.resolveTargetAsync(
			token.rawPath,
			token.dest,
			document.uri.toString()
		);
		if (!resolution.ok || resolution.copies.length === 0) {
			return undefined;
		}
		const locations = resolution.copies.map((copy) => this.locationFor(copy.file, copy.range));
		return locations.length === 1 ? locations[0] : locations;
	}

	async provideReferences(
		document: vscode.TextDocument,
		position: vscode.Position,
		context: vscode.ReferenceContext
	): Promise<vscode.Location[]> {
		const state = await this.ready(document);
		if (state === undefined) {
			return [];
		}
		return state.ecuc
			? this.engineReferences(document, position, state.version)
			: this.fileReferencesFor(document, position);
	}

	private async engineReferences(
		document: vscode.TextDocument,
		position: vscode.Position,
		version: number
	): Promise<vscode.Location[]> {
		const answer = await this.ask(
			() => this.engine.textToken(document.uri.toString(), version, document.offsetAt(position)),
			undefined
		);
		return answer === undefined ? [] : this.answerReferences(document, answer);
	}

	private async answerReferences(
		document: vscode.TextDocument,
		answer: EngineTextTokenAnswer
	): Promise<vscode.Location[]> {
		if (answer.token !== null) {
			return this.tokenReferences(document, answer.token);
		}
		return answer.element === null ? [] : this.elementReferences(document, answer.element);
	}

	private async tokenReferences(
		document: vscode.TextDocument,
		token: EngineTextToken
	): Promise<vscode.Location[]> {
		return token.kind === 'definition'
			? this.definitionReferences(token.rawPath)
			: this.targetReferences(document, token);
	}

	private async fileReferencesFor(
		document: vscode.TextDocument,
		position: vscode.Position
	): Promise<vscode.Location[]> {
		const file = await this.fileIndex(document);
		return this.fileReferences(file, document.offsetAt(position));
	}

	private async definitionReferences(rawPath: string): Promise<vscode.Location[]> {
		return (await this.index.definitionUsersAsync(rawPath)).map((user) =>
			this.locationFor(user.file, user.range)
		);
	}

	private async targetReferences(
		document: vscode.TextDocument,
		token: EngineTextToken
	): Promise<vscode.Location[]> {
		const resolution = await this.index.resolveTargetAsync(
			token.rawPath,
			token.dest,
			document.uri.toString()
		);
		if (!resolution.ok || resolution.copies.length === 0) {
			return [];
		}
		const perCopy = await Promise.all(
			resolution.copies.map((copy) => this.index.referencesForAsync(copy))
		);
		return perCopy.flatMap((references) =>
			references.map((reference) => this.locationFor(reference.file, reference.range))
		);
	}

	private async elementReferences(
		document: vscode.TextDocument,
		element: EngineTextElement
	): Promise<vscode.Location[]> {
		const target: IndexElement = {
			kind: element.kind === 'module' ? 'module' : 'container',
			path: element.path,
			file: document.uri.toString(),
			range: element.range,
		};
		return (await this.index.referencesForAsync(target)).map((reference) =>
			this.locationFor(reference.file, reference.range)
		);
	}

	private async fileReferences(file: FileIndex, offset: number): Promise<vscode.Location[]> {
		const definition = definitionAt(file, offset);
		if (definition !== undefined) {
			return this.definitionReferences(definition.path);
		}
		return [];
	}

	private locationFor(file: string, range: Range): vscode.Location {
		return new vscode.Location(vscode.Uri.parse(file), this.rangeFor(file, range));
	}

	async provideDocumentLinks(document: vscode.TextDocument): Promise<vscode.DocumentLink[]> {
		const state = await this.ready(document);
		if (state === undefined || !state.ecuc) {
			return [];
		}
		const links = await this.ask(
			() => this.engine.textLinks(document.uri.toString(), state.version),
			[]
		);
		return links.map((data) => this.toLink(document, data));
	}

	private toLink(document: vscode.TextDocument, data: EngineTextLink): vscode.DocumentLink {
		const link = new vscode.DocumentLink(
			this.range(document, data.range),
			this.uriWithLine(data.target.file, data.target.range.start)
		);
		link.tooltip = data.tooltip;
		return link;
	}

	async provideHover(
		document: vscode.TextDocument,
		position: vscode.Position
	): Promise<vscode.Hover | undefined> {
		const state = await this.ready(document);
		if (state === undefined || !state.ecuc) {
			return undefined;
		}
		const hover = await this.ask(
			() =>
				this.engine.textHover(
					document.uri.toString(),
					state.version,
					document.offsetAt(position)
				),
			null
		);
		return hover === null ? undefined : this.toHover(document, hover);
	}

	private toHover(document: vscode.TextDocument, hover: EngineTextHover): vscode.Hover {
		return new vscode.Hover(
			new vscode.MarkdownString(hover.markdown),
			this.range(document, hover.range)
		);
	}

	private async tokenAt(
		document: vscode.TextDocument,
		position: vscode.Position,
		version: number
	): Promise<EngineTextToken | undefined> {
		const answer = await this.ask(
			() =>
				this.engine.textToken(
					document.uri.toString(),
					version,
					document.offsetAt(position)
				),
			undefined
		);
		return answer?.token ?? undefined;
	}

	private toSymbol(document: vscode.TextDocument, symbol: EngineTextSymbol): vscode.DocumentSymbol {
		const result = new vscode.DocumentSymbol(
			symbol.name,
			symbol.detail ?? '',
			symbolKind(symbol.kind),
			this.range(document, symbol.range),
			this.range(document, symbol.selectionRange)
		);
		result.children = symbol.children.map((child) => this.toSymbol(document, child));
		return result;
	}

	private range(document: vscode.TextDocument, range: Range): vscode.Range {
		return new vscode.Range(document.positionAt(range.start), document.positionAt(range.end));
	}

	private rangeFor(file: string, range: Range): vscode.Range {
		const lineStarts = this.index.lineStartsFor(file);
		const start = positionAt(lineStarts, range.start);
		const end = positionAt(lineStarts, range.end);
		return new vscode.Range(start.line, start.character, end.line, end.character);
	}

	private uriWithLine(file: string, offset: number): vscode.Uri {
		const lineStarts = this.index.lineStartsFor(file);
		const position = positionAt(lineStarts, offset);
		return vscode.Uri.parse(file).with({ fragment: `L${position.line + 1}` });
	}

	private indexable(document: vscode.TextDocument): boolean {
		return indexSettings().enabled && isIndexableUri(document.uri);
	}

	/** Shared provider guard: indexable, not oversized and open in the engine. */
	private async ready(document: vscode.TextDocument): Promise<CachedText | undefined> {
		if (!this.indexable(document)) {
			return undefined;
		}
		const state = await this.ensure(document);
		return state?.oversized === true ? undefined : state;
	}

	/** Opens `document` in the engine once per version, or marks it oversized. */
	private async ensure(document: vscode.TextDocument): Promise<CachedText | undefined> {
		const key = document.uri.toString();
		const existing = this.cache.get(key);
		if (existing?.version === document.version) {
			return existing;
		}
		const openKey = `${key}@${document.version}`;
		const pending = this.opening.get(openKey);
		if (pending !== undefined) {
			return pending;
		}
		const promise = this.reload(document, key, existing).finally(() => {
			this.opening.delete(openKey);
		});
		this.opening.set(openKey, promise);
		return promise;
	}

	private async reload(
		document: vscode.TextDocument,
		key: string,
		existing: CachedText | undefined
	): Promise<CachedText | undefined> {
		const text = document.getText();
		return text.length > indexSettings().maxBytes
			? this.markOversized(document, key, existing)
			: this.open(key, document.version, text);
	}

	private async markOversized(
		document: vscode.TextDocument,
		key: string,
		existing: CachedText | undefined
	): Promise<CachedText> {
		const state: CachedText = { version: document.version, ecuc: false, oversized: true };
		this.cache.set(key, state);
		await this.closeIfEcuc(key, existing);
		return state;
	}

	private async closeIfEcuc(key: string, existing: CachedText | undefined): Promise<void> {
		if (existing?.ecuc) {
			await this.ask(() => this.engine.closeText(key));
		}
	}

	private async open(
		key: string,
		version: number,
		text: string
	): Promise<CachedText | undefined> {
		try {
			const opened = await this.engine.openText(key, version, text);
			const state: CachedText = { version: opened.version, ecuc: opened.ecuc };
			this.cache.set(key, state);
			return state;
		} catch (error) {
			this.cache.delete(key);
			await this.report(error);
			return undefined;
		}
	}

	private async fileIndex(document: vscode.TextDocument): Promise<FileIndex> {
		return this.index.fileIndexAsync(document.uri, document.getText());
	}

	private async ask<T>(run: () => Promise<T>): Promise<T | undefined>;
	private async ask<T>(run: () => Promise<T>, fallback: T): Promise<T>;
	private async ask<T>(run: () => Promise<T>, fallback?: T): Promise<T | undefined> {
		try {
			return await run();
		} catch (error) {
			await this.report(error);
			return fallback;
		}
	}

	private async report(error: unknown): Promise<void> {
		// A failure can mean the engine restarted: drop every cached handle so the
		// next request reopens the document in the current process. Log once.
		this.cache.clear();
		this.opening.clear();
		if (this.loggedFailure) {
			return;
		}
		this.loggedFailure = true;
		const state = await this.engineState();
		console.error(
			`ARXML Scope: text features engine request failed (${state}): ${messageOf(error)}`
		);
	}

	private async engineState(): Promise<string> {
		if (this.engine.health === undefined) {
			return 'unknown';
		}
		try {
			return (await this.engine.health()).state;
		} catch {
			return 'unknown';
		}
	}

	/** Drops the local and engine cache entry for a closed document. */
	forget(uri: string): void {
		this.cache.delete(uri);
		void this.engine.closeText(uri).catch(() => undefined);
	}
}

/** A definition whose own range contains `offset` (definition files). */
function definitionAt(file: FileIndex, offset: number): IndexDefinition | undefined {
	const hits = file.definitions.filter((definition) => containsOffset(definition, offset));
	return hits.reduce<IndexDefinition | undefined>(
		(best, definition) =>
			best === undefined || definition.range.end - definition.range.start < best.range.end - best.range.start
				? definition
				: best,
		undefined
	);
}

function containsOffset(definition: IndexDefinition, offset: number): boolean {
	return definition.range.start <= offset && offset <= definition.range.end;
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function symbolKind(kind: EngineTextSymbol['kind']): vscode.SymbolKind {
	switch (kind) {
		case 'module':
			return vscode.SymbolKind.Module;
		case 'container':
			return vscode.SymbolKind.Namespace;
		case 'reference':
			return vscode.SymbolKind.Object;
		default:
			return vscode.SymbolKind.Field;
	}
}

function symbolKindFor(definitionKind: string): vscode.SymbolKind {
	if (definitionKind.endsWith('-MODULE-DEF')) {
		return vscode.SymbolKind.Module;
	}
	if (definitionKind.endsWith('-CONTAINER-DEF')) {
		return vscode.SymbolKind.Namespace;
	}
	if (definitionKind.endsWith('-REFERENCE-DEF')) {
		return vscode.SymbolKind.Object;
	}
	return vscode.SymbolKind.Field;
}

/** Registers the text-editor providers; every subscription is owned by `context`. */
export function registerTextFeatures(
	context: vscode.ExtensionContext,
	index: IndexService,
	engine: CoreEngine
): void {
	const features = new TextFeatures(index, engine);
	context.subscriptions.push(
		vscode.workspace.onDidCloseTextDocument((document) => features.forget(document.uri.toString())),
		vscode.languages.registerDocumentSymbolProvider(SELECTOR, features),
		vscode.languages.registerDefinitionProvider(SELECTOR, features),
		vscode.languages.registerReferenceProvider(SELECTOR, features),
		vscode.languages.registerDocumentLinkProvider(SELECTOR, features),
		vscode.languages.registerHoverProvider(SELECTOR, features)
	);
}
