/**
 * Index parity: the engine's streaming `index.file` builder must match the
 * TypeScript `buildFileIndex` oracle, including offsets, encodings, hashes and
 * the element/reference/definition shape.
 *
 * The TypeScript builder stays the oracle until the B3 parity gate retires it.
 * `rust/arxml-core/tests/index_golden.rs` pins the same fixtures to committed
 * JSON so the Rust builder is covered without Node.
 */

import * as assert from 'assert';
import { readFileSync, readdirSync } from 'node:fs';
import * as path from 'node:path';

import { buildFileIndex } from '../../core/index/indexBuilder';
import { EngineClient } from '../../host/engine/engineClient';
import { enginePath } from '../../host/engine/engineLoader';
import { assertIndexParity } from './intentionalDifferences';

const ROOT = path.resolve(__dirname, '..', '..', '..');
const FIXTURES = path.join(ROOT, 'src', 'test', 'fixtures');

function fixtureFiles(): string[] {
	return readdirSync(FIXTURES, { recursive: true, encoding: 'utf8' })
		.filter((file) => file.endsWith('.arxml'))
		.map((file) => path.join(FIXTURES, file))
		.sort();
}

suite('index parity', () => {
	test('engine index.file matches the TypeScript index builder', async () => {
		const files = fixtureFiles();
		assert.ok(files.length > 0, 'index fixtures are required');

		const binary = enginePath(ROOT);
		const client = await EngineClient.start({ binary, root: ROOT });
		try {
			for (const file of files) {
				const relative = path.relative(ROOT, file).replaceAll('\\', '/');
				const text = readFileSync(file, 'utf8');
				const uri = `file:///${relative}`;
				const expected = JSON.parse(JSON.stringify(buildFileIndex(uri, text))) as unknown;
				const answer = await client.request('index.file', { uri }, text);
				assert.ok(answer.header.ok, `${relative}: ${String(answer.header.reason ?? 'engine failed')}`);
				const actual = JSON.parse(answer.body.toString('utf8')) as unknown;
				const id = relative
					.replace(/^src\/test\/fixtures\//, '')
					.replace(/\.arxml$/, '');
				assertIndexParity(`index:${id}`, actual, expected);
			}
		} finally {
			client.dispose();
		}
	});
});
