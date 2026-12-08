/**
 * Text-feature parity: the engine's symbols, tokens, links and hover against the
 * TypeScript oracle on the committed fixtures.
 *
 * The oracle owns the text scan and formatting rules; definition and target
 * resolution stay in the engine on both sides, so this suite checks the routing
 * and markdown the flip introduces.
 */
import * as assert from 'node:assert';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { isEcucValues } from '../../core/ecuc/detect';
import { scanEcucValues } from '../../core/ecuc/scanner';
import type { EcucDocumentModel, Range } from '../../core/ecuc/model';
import type {
	DefinitionInfo,
	IndexDefinition,
	IndexElement,
} from '../../core/index/indexModel';
import { EngineClient } from '../../host/engine/engineClient';
import { enginePath } from '../../host/engine/engineLoader';
import { documentSymbols, refTokenAt, refTokens, type RefToken, type SymbolData } from './oracleText';

const ROOT = path.resolve(__dirname, '..', '..', '..');
const FIXTURES = path.join(ROOT, 'src', 'test', 'fixtures');
const DEFINITIONS = path.join(FIXTURES, 'index', 'module-def.arxml');

interface EngineTokenAnswer {
	token: RefToken | null;
	element: { kind: string; path?: string; range: Range } | null;
}

interface EngineLink {
	range: Range;
	target: { file: string; range: Range };
	tooltip: string;
}

interface EngineHover {
	markdown: string;
	range: Range;
}

interface Resolution {
	ok: boolean;
	copies: IndexElement[];
	element?: IndexElement;
}

/** The plain-JSON body of one engine reply. */
async function body<T>(
	client: EngineClient,
	op: string,
	header: Record<string, unknown>,
	text?: string
): Promise<T> {
	const frame = text === undefined
		? await client.request(op, header)
		: await client.request(op, header, text);
	return JSON.parse(frame.body.toString('utf8')) as T;
}

function fixtureFiles(): string[] {
	return readdirSync(FIXTURES, { recursive: true, encoding: 'utf8' })
		.filter((file) => file.endsWith('.arxml'))
		.map((file) => path.join(FIXTURES, file))
		.sort();
}

function clip(value: unknown): string {
	const text = JSON.stringify(value);
	return text.length > 500 ? `${text.slice(0, 500)}...` : text;
}

function firstDifference(actual: unknown, expected: unknown, label: string): string | undefined {
	return isDeepStrictEqual(actual, expected)
		? undefined
		: `${label}: engine ${clip(actual)} !== oracle ${clip(expected)}`;
}

/** Definition and target lookups through the same engine index commands. */
class Lookup {
	private readonly definitions = new Map<string, DefinitionInfo | null>();

	constructor(private readonly client: EngineClient) {}

	async definition(rawPath: string): Promise<DefinitionInfo | undefined> {
		const cached = this.definitions.get(rawPath);
		if (cached !== undefined) {
			return cached ?? undefined;
		}
		const info = await body<DefinitionInfo | null>(this.client, 'index.definition', {
			definitionRef: rawPath,
		});
		this.definitions.set(rawPath, info);
		return info ?? undefined;
	}

	async definitionEntry(rawPath: string): Promise<IndexDefinition | undefined> {
		const entry = await body<IndexDefinition | null>(this.client, 'index.definitionEntry', {
			definitionRef: rawPath,
		});
		return entry ?? undefined;
	}

	async resolveTarget(
		rawPath: string,
		dest: string | undefined,
		sourceFile: string
	): Promise<Resolution> {
		return body<Resolution>(this.client, 'index.resolveTarget', {
			path: rawPath,
			dest,
			sourceFile,
		});
	}
}

function appendOptionalLine(lines: string[], label: string, value: string | undefined): void {
	if (value !== undefined) {
		lines.push(`${label}: ${value}`);
	}
}

function appendOptionalText(lines: string[], value: string | undefined): void {
	if (value !== undefined) {
		lines.push(value);
	}
}

/** The host's definition hover, ported to the oracle side. */
async function definitionMarkdown(
	lookup: Lookup,
	rawPath: string
): Promise<string | undefined> {
	const info = await lookup.definition(rawPath);
	if (info === undefined) {
		return undefined;
	}
	const lines = [`**${info.type}** \`${rawPath}\``];
	appendOptionalLine(lines, 'Range', info.range);
	appendOptionalLine(lines, 'Multiplicity', info.multiplicity);
	appendOptionalText(lines, info.description);
	lines.push(`_${info.fileName}_`);
	return lines.join('\n\n');
}

async function appendDefinitionLines(
	lookup: Lookup,
	lines: string[],
	element: IndexElement
): Promise<void> {
	if (element.definitionRef === undefined) {
		return;
	}
	const definition = await lookup.definition(element.definitionRef);
	if (definition === undefined) {
		return;
	}
	lines.push(`Type: ${definition.type}`);
	appendOptionalLine(lines, 'Range', definition.range);
	appendOptionalLine(lines, 'Multiplicity', definition.multiplicity);
	appendOptionalText(lines, definition.description);
}

function copiesLine(resolution: Resolution): string {
	const names = resolution.copies.map((copy) => copy.file.split('/').pop());
	return `Copies: ${names.join(', ')}`;
}

async function renderTarget(
	lookup: Lookup,
	token: RefToken,
	resolution: Resolution,
	element: IndexElement
): Promise<string> {
	const lines = [
		`**Target** \`${element.path ?? token.rawPath}\``,
		`Kind: ${element.kind}`,
	];
	if (resolution.copies.length > 1) {
		lines.push(copiesLine(resolution));
	}
	await appendDefinitionLines(lookup, lines, element);
	return lines.join('\n\n');
}

async function targetMarkdown(
	lookup: Lookup,
	token: RefToken,
	sourceFile: string
): Promise<string | undefined> {
	const resolution = await lookup.resolveTarget(token.rawPath, token.dest, sourceFile);
	if (!resolution.ok || resolution.element === undefined) {
		return undefined;
	}
	return renderTarget(lookup, token, resolution, resolution.element);
}

/** The host's hover for one token, including the unresolved fallback. */
async function expectedHover(
	lookup: Lookup,
	token: RefToken,
	sourceFile: string
): Promise<EngineHover> {
	const description = token.kind === 'definition'
		? await definitionMarkdown(lookup, token.rawPath)
		: await targetMarkdown(lookup, token, sourceFile);
	return {
		markdown: description ?? `No indexed target for \`${token.rawPath}\`.`,
		range: token.range,
	};
}

async function definitionLink(
	lookup: Lookup,
	token: RefToken
): Promise<EngineLink | undefined> {
	const definition = await lookup.definitionEntry(token.rawPath);
	return definition === undefined
		? undefined
		: {
			range: token.range,
			target: { file: definition.file, range: definition.range },
			tooltip: token.rawPath,
		};
}

async function targetLink(
	lookup: Lookup,
	token: RefToken,
	sourceFile: string
): Promise<EngineLink | undefined> {
	const resolution = await lookup.resolveTarget(token.rawPath, token.dest, sourceFile);
	if (!resolution.ok || resolution.copies.length !== 1 || resolution.element === undefined) {
		return undefined;
	}
	return {
		range: token.range,
		target: { file: resolution.element.file, range: resolution.element.range },
		tooltip: token.rawPath,
	};
}

async function linkFor(
	lookup: Lookup,
	token: RefToken,
	sourceFile: string
): Promise<EngineLink | undefined> {
	return token.kind === 'definition'
		? definitionLink(lookup, token)
		: targetLink(lookup, token, sourceFile);
}

/** The host's resolvable links for the oracle token list. */
async function expectedLinks(
	lookup: Lookup,
	tokens: readonly RefToken[],
	sourceFile: string
): Promise<EngineLink[]> {
	const links: EngineLink[] = [];
	for (const token of tokens) {
		const link = await linkFor(lookup, token, sourceFile);
		if (link !== undefined) {
			links.push(link);
		}
	}
	return links;
}

async function checkToken(
	client: EngineClient,
	uri: string,
	model: EcucDocumentModel,
	token: RefToken
): Promise<string[]> {
	const failures: string[] = [];
	const offsets = [token.range.start, token.range.end, Math.floor((token.range.start + token.range.end) / 2)];
	for (const offset of offsets) {
		const answer = await body<EngineTokenAnswer>(client, 'text.token', { uri, version: 1, offset });
		const expected = refTokenAt(model, offset) ?? null;
		const mismatch = firstDifference(answer.token, expected, `token@${offset}`);
		if (mismatch !== undefined) {
			failures.push(mismatch);
		}
	}
	return failures;
}

function pushDefined(target: string[], values: Array<string | undefined>, prefix = ''): void {
	for (const value of values) {
		if (value !== undefined) {
			target.push(`${prefix}${value}`);
		}
	}
}

async function checkSymbols(
	client: EngineClient,
	uri: string,
	ecuc: boolean,
	model: EcucDocumentModel
): Promise<string | undefined> {
	const symbols = await body<SymbolData[] | null>(client, 'text.symbols', { uri, version: 1 });
	const expected = ecuc ? documentSymbols(model) : null;
	return firstDifference(symbols, expected, 'symbols');
}

async function checkFixture(client: EngineClient, file: string): Promise<string[]> {
	const failures: string[] = [];
	const relative = path.relative(ROOT, file).replaceAll('\\', '/');
	const text = readFileSync(file, 'utf8');
	const uri = file.replaceAll('\\', '/');
	const opened = await body<{ ecuc: boolean }>(client, 'text.open', { uri, version: 1 }, text);
	const ecuc = isEcucValues(text, file);
	const model = scanEcucValues(text);
	const ecucMismatch = opened.ecuc === ecuc ? undefined : `ecuc ${opened.ecuc} !== ${ecuc}`;
	pushDefined(failures, [ecucMismatch, await checkSymbols(client, uri, ecuc, model)], `${relative}: `);
	for (const token of refTokens(model)) {
		pushDefined(failures, await checkToken(client, uri, model, token), `${relative}: `);
	}
	await client.request('text.close', { uri });
	return failures;
}

async function checkLinksAndHover(client: EngineClient): Promise<string[]> {
	const failures: string[] = [];
	const text = readFileSync(path.join(FIXTURES, 'index', 'values.arxml'), 'utf8');
	const uri = '/values/values.arxml';
	await body(client, 'text.open', { uri, version: 1 }, text);
	const model = scanEcucValues(text);
	const tokens = refTokens(model);
	const lookup = new Lookup(client);
	const links = await body<EngineLink[]>(client, 'text.links', { uri, version: 1 });
	const expected = await expectedLinks(lookup, tokens, uri);
	const linkMismatch = firstDifference(links, expected, 'links');
	if (linkMismatch !== undefined) {
		failures.push(linkMismatch);
	}
	for (const token of tokens) {
		const hover = await body<EngineHover | null>(client, 'text.hover', {
			uri,
			version: 1,
			offset: token.range.start,
		});
		const wanted = await expectedHover(lookup, token, uri);
		const mismatch = firstDifference(hover, wanted, `hover@${token.range.start}`);
		if (mismatch !== undefined) {
			failures.push(mismatch);
		}
	}
	return failures;
}

function syntheticBody(): string {
	return [
		'<?xml version="1.0" encoding="UTF-8"?>',
		'<AUTOSAR><AR-PACKAGES><AR-PACKAGE><SHORT-NAME>P&amp;äck</SHORT-NAME><ELEMENTS>',
		'<ECUC-MODULE-CONFIGURATION-VALUES><SHORT-NAME>M</SHORT-NAME>',
		'<DEFINITION-REF DEST="ECUC-MODULE-DEF">/D/M</DEFINITION-REF>',
		'<CONTAINERS><ECUC-CONTAINER-VALUE><SHORT-NAME>C</SHORT-NAME>',
		'<DEFINITION-REF DEST="ECUC-PARAM-CONF-CONTAINER-DEF">/D/M/C</DEFINITION-REF>',
		'<PARAMETER-VALUES><ECUC-TEXTUAL-PARAM-VALUE>',
		'<DEFINITION-REF DEST="ECUC-STRING-PARAM-DEF">/D/M/C/Name</DEFINITION-REF>',
		'<VALUE>ü&amp;值</VALUE></ECUC-TEXTUAL-PARAM-VALUE></PARAMETER-VALUES>',
		'</ECUC-CONTAINER-VALUE></CONTAINERS>',
		'</ECUC-MODULE-CONFIGURATION-VALUES></ELEMENTS></AR-PACKAGE></AR-PACKAGES></AUTOSAR>',
	].join('\r\n');
}

async function checkVariant(
	client: EngineClient,
	name: string,
	text: string
): Promise<string[]> {
	const failures: string[] = [];
	const uri = `/synthetic/${name}.arxml`;
	await body(client, 'text.open', { uri, version: 1 }, text);
	const model = scanEcucValues(text);
	pushDefined(failures, [await checkSymbols(client, uri, true, model)], `${name} `);
	for (const token of refTokens(model)) {
		const answer = await body<EngineTokenAnswer>(client, 'text.token', {
			uri,
			version: 1,
			offset: token.range.start,
		});
		const expected = refTokenAt(model, token.range.start) ?? null;
		pushDefined(failures, [firstDifference(answer.token, expected, `${name} token`)]);
	}
	await client.request('text.close', { uri });
	return failures;
}

function startEngine(): Promise<EngineClient> {
	const binary = enginePath(ROOT);
	assert.ok(
		existsSync(binary),
		'the engine is required by the test/package build; run npm run engine:build'
	);
	return EngineClient.start({ binary, root: ROOT });
}

suite('text features parity (TypeScript oracle vs engine)', () => {
	test('symbols and tokens match on every fixture', async function () {
		this.timeout(120_000);
		const client = await startEngine();
		const failures: string[] = [];
		try {
			for (const file of fixtureFiles()) {
				failures.push(...(await checkFixture(client, file)));
			}
		} finally {
			client.dispose();
		}
		assert.deepStrictEqual(
			failures,
			[],
			`${failures.length} text checks differ:\n${failures.slice(0, 12).join('\n')}`
		);
	});

	test('links and hover match the oracle formatting', async function () {
		this.timeout(120_000);
		const client = await startEngine();
		const failures: string[] = [];
		try {
			await client.request('index.load', { uri: '/defs/module-def.arxml' }, readFileSync(DEFINITIONS, 'utf8'));
			failures.push(...(await checkLinksAndHover(client)));
		} finally {
			client.dispose();
		}
		assert.deepStrictEqual(
			failures,
			[],
			`${failures.length} link/hover checks differ:\n${failures.slice(0, 12).join('\n')}`
		);
	});

	test('offsets survive BOM, CRLF, entities and multi-byte text', async function () {
		this.timeout(60_000);
		const client = await startEngine();
		const bodyText = syntheticBody();
		const variants = [
			{ name: 'crlf', text: bodyText },
			{ name: 'bom', text: `\uFEFF${bodyText}` },
			{ name: 'lf', text: bodyText.replaceAll('\r\n', '\n') },
		];
		const failures: string[] = [];
		try {
			for (const variant of variants) {
				failures.push(...(await checkVariant(client, variant.name, variant.text)));
			}
		} finally {
			client.dispose();
		}
		assert.deepStrictEqual(failures, [], failures.join('\n'));
	});
});
