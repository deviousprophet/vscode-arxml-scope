import * as assert from 'assert';

import { buildFileIndex } from '../../core/index/indexBuilder';
import { WorkspaceIndex } from '../../core/index/workspaceIndex';
import { DEFAULT_SEVERITIES } from '../../core/validation/types';
import { validateWorkspace } from '../../core/validation/validate';
import { fixtureText } from './modelTestUtils';

const FOLDER = 'validation/conditions';

function conditionWorkspace(files: readonly string[]): WorkspaceIndex {
	const index = new WorkspaceIndex();
	index.upsert(buildFileIndex('file:///defs.arxml', fixtureText(`${FOLDER}/defs.arxml`)));
	for (const file of files) {
		index.upsert(buildFileIndex(`file:///${file}.arxml`, fixtureText(`${FOLDER}/${file}.arxml`)));
	}
	return index;
}

function duplicates(index: WorkspaceIndex) {
	return validateWorkspace(index, DEFAULT_SEVERITIES).filter(
		(diagnostic) => diagnostic.rule === 'duplicateShortName'
	);
}

suite('ECUC validation conditions (core)', () => {
	test('equal conditions with different values still conflict, as warnings', () => {
		const diagnostics = duplicates(conditionWorkspace(['equal-condition-a', 'equal-condition-b']));
		assert.ok(diagnostics.length > 0, 'expected a conflicting-copy diagnostic');
		assert.ok(diagnostics.every((diagnostic) => diagnostic.severity === 'warning'));
		const container = diagnostics.find((diagnostic) =>
			diagnostic.message.includes('/Cond/M/C')
		);
		assert.ok(container, 'expected the container copy conflict');
		assert.ok(container.message.includes('in 2 files'));
	});

	test('different conditions are alternatives and stay silent', () => {
		assert.deepStrictEqual(
			duplicates(conditionWorkspace(['different-conditions-a', 'different-conditions-b'])),
			[]
		);
	});

	test('an unconditional copy and a conditional copy are not compared', () => {
		assert.deepStrictEqual(duplicates(conditionWorkspace(['unconditional', 'conditional'])), []);
	});

	test('an inherited parent condition is part of the comparison key', () => {
		const index = conditionWorkspace(['inherited-different-a', 'inherited-different-b']);
		assert.deepStrictEqual(duplicates(index), []);
		const file = index.fileList().find((candidate) => candidate.uri.endsWith('inherited-different-a.arxml'));
		assert.ok(file, 'expected the indexed file');
		const container = file.elements.find((element) => element.path === '/Cond/M/C');
		assert.ok(container, 'expected the container element');
		assert.strictEqual(container.syscond, undefined, 'the container has no own guard');
		assert.strictEqual(container.effectiveSyscond, '(A==1)');
	});

	test('an equal inherited parent condition still reports the conflict', () => {
		const diagnostics = duplicates(conditionWorkspace(['inherited-same-a', 'inherited-same-b']));
		assert.ok(
			diagnostics.some((diagnostic) => diagnostic.message.includes('/Cond/M/C')),
			'expected the container copy conflict'
		);
	});

	test('different conditions inside one file are alternatives', () => {
		assert.deepStrictEqual(duplicates(conditionWorkspace(['variants-one-file'])), []);
	});

	test('different conditions in separate files are alternatives', () => {
		assert.deepStrictEqual(
			duplicates(conditionWorkspace(['variants-separate-a', 'variants-separate-b'])),
			[]
		);
	});

	test('child parameters under different own conditions are alternatives', () => {
		assert.deepStrictEqual(
			duplicates(conditionWorkspace(['parameter-conditions-a', 'parameter-conditions-b'])),
			[]
		);
	});

	test('child references under different own conditions are alternatives', () => {
		assert.deepStrictEqual(
			duplicates(conditionWorkspace(['reference-conditions-a', 'reference-conditions-b'])),
			[]
		);
	});

	test('a multi-ECU workspace keeps real conflicts across all files', () => {
		const diagnostics = duplicates(conditionWorkspace(['ecu-a', 'ecu-b', 'ecu-c']));
		const container = diagnostics.find((diagnostic) => diagnostic.message.includes('/Cond/M/C'));
		assert.ok(container, 'expected all three ECU copies to conflict');
		assert.ok(container.message.includes('in 3 files'));
		assert.strictEqual(container.severity, 'warning');
	});
});
