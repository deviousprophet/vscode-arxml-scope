/**
 * The save/index boundary: which engine patches leave a file's index projection untouched.
 *
 * Only a parameter value edit is safe to skip reindexing. A structural change, a reference
 * target change, a container change, or an engine that could not answer must reindex.
 */
import * as assert from 'assert';
import type { EcucRow } from '../../core/ecuc/renderRows';
import { isParameterValuePatch } from '../../host/engine/coreEngine';
import type { EngineRowPatch } from '../../host/engine/coreEngine';

function patch(kind: EcucRow['kind'], structural = false): EngineRowPatch {
	return { at: 0, remove: 0, rows: [{ kind } as unknown as EcucRow], structural };
}

suite('index projection stability (extension)', () => {
	test('a parameter value patch cannot change the index projection', () => {
		assert.strictEqual(isParameterValuePatch(patch('parameter')), true);
	});

	test('structural, reference, container and missing patches always reindex', () => {
		assert.strictEqual(isParameterValuePatch(undefined), false);
		assert.strictEqual(isParameterValuePatch(patch('parameter', true)), false);
		assert.strictEqual(isParameterValuePatch(patch('reference')), false);
		assert.strictEqual(isParameterValuePatch(patch('container')), false);
	});
});
