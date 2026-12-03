/**
 * Index parity: the engine's `index.file` builder must match the committed
 * golden JSON in `rust/arxml-core/tests/golden/index/`.
 *
 * The golden files are the oracle; the TypeScript builder is gone. The Rust
 * unit test (`rust/arxml-core/tests/index_golden.rs`) pins the same fixtures, so
 * both sides of the cutover compare against one answer set.
 */

import * as assert from 'assert';
import { readFileSync, readdirSync } from 'node:fs';
import * as path from 'node:path';

import { EngineClient } from '../../host/engine/engineClient';
import { enginePath } from '../../host/engine/engineLoader';
import { detectEncoding } from '../../core/text/encoding';
import { compileExcludes } from '../../core/index/glob';
import { assertIndexParity } from './intentionalDifferences';

const ROOT = path.resolve(__dirname, '..', '..', '..');
const FIXTURES = path.join(ROOT, 'src', 'test', 'fixtures');
const GOLDEN = path.join(ROOT, 'rust', 'arxml-core', 'tests', 'golden', 'index');

/** `(golden name, parity id, uri, fixture below src/test/fixtures)`. */
const CASES: ReadonlyArray<{ golden: string; id: string; uri: string; fixture: string }> = [
	{ golden: 'values', id: 'index:index/values', uri: 'file:///values.arxml', fixture: 'index/values.arxml' },
	{
		golden: 'module-def',
		id: 'index:index/module-def',
		uri: 'file:///module-def.arxml',
		fixture: 'index/module-def.arxml'
	},
	{ golden: 'suffixes', id: 'index:suffixes', uri: 'file:///suffixes.arxml', fixture: 'suffixes.arxml' },
	{ golden: 'cdata', id: 'index:editing/cdata', uri: 'file:///editing/cdata.arxml', fixture: 'editing/cdata.arxml' },
	{ golden: 'crlf', id: 'index:editing/crlf', uri: 'file:///editing/crlf.arxml', fixture: 'editing/crlf.arxml' }
];

function fixtureFiles(): string[] {
	return readdirSync(FIXTURES, { recursive: true, encoding: 'utf8' })
		.filter((file) => file.endsWith('.arxml'))
		.map((file) => path.join(FIXTURES, file))
		.sort();
}

/** The committed workspace golden, for the matcher and encoding cases. */
function workspaceGolden(): {
	excludes: Array<{ patterns: string[]; paths: string[]; matches: boolean[] }>;
	encodings: Array<{ bytes: number[]; detected: unknown }>;
	decodes: Array<{ bytes: number[]; text: string }>;
} {
	return JSON.parse(readFileSync(path.join(GOLDEN, 'workspace.json'), 'utf8')) as never;
}

suite('index parity', () => {
	test('engine index.file matches the committed goldens', async () => {
		const binary = enginePath(ROOT);
		const client = await EngineClient.start({ binary, root: ROOT });
		try {
			for (const entry of CASES) {
				const text = readFileSync(path.join(FIXTURES, entry.fixture), 'utf8');
				const expected = JSON.parse(readFileSync(path.join(GOLDEN, `${entry.golden}.json`), 'utf8')) as unknown;
				const answer = await client.request('index.file', { uri: entry.uri }, text);
				assert.ok(answer.header.ok, `${entry.fixture}: ${String(answer.header.reason ?? 'engine failed')}`);
				const actual = JSON.parse(answer.body.toString('utf8')) as unknown;
				assertIndexParity(entry.id, actual, expected);
			}
		} finally {
			client.dispose();
		}
	});

	test('every fixture returns an engine index answer', async () => {
		const files = fixtureFiles();
		assert.ok(files.length > 0, 'index fixtures are required');
		const binary = enginePath(ROOT);
		const client = await EngineClient.start({ binary, root: ROOT });
		try {
			for (const file of files) {
				const relative = path.relative(ROOT, file).replaceAll('\\', '/');
				const answer = await client.request(
					'index.file',
					{ uri: `file:///${relative}` },
					readFileSync(file, 'utf8')
				);
				assert.ok(answer.header.ok, `${relative}: ${String(answer.header.reason ?? 'engine failed')}`);
			}
		} finally {
			client.dispose();
		}
	});
});

suite('index matchers', () => {
	test('exclude globs match the committed golden', () => {
		for (const entry of workspaceGolden().excludes) {
			const matcher = compileExcludes(entry.patterns);
			assert.deepStrictEqual(
				entry.paths.map((relative) => matcher(relative)),
				entry.matches
			);
		}
	});

	test('encoding detection and decoding match the committed golden', () => {
		const golden = workspaceGolden();
		for (const entry of golden.encodings) {
			assert.deepStrictEqual(plain(detectEncoding(Uint8Array.from(entry.bytes)) ?? null), entry.detected);
		}
		for (const entry of golden.decodes) {
			const bytes = Uint8Array.from(entry.bytes);
			const detected = detectEncoding(bytes);
			assert.ok(detected !== undefined, `decode case has no encoding: ${entry.bytes.join(',')}`);
			const text = new TextDecoder(detected.label).decode(bytes.subarray(detected.bomBytes));
			assert.strictEqual(text, entry.text);
		}
	});
});

function plain<T>(value: T): T {
	return JSON.parse(JSON.stringify(value)) as T;
}
