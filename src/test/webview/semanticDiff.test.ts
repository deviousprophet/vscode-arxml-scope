import * as assert from 'assert';

import { buildNodeIndex } from '../../core/ecuc/nodeId';
import { buildRows } from '../../core/ecuc/renderRows';
import { scanEcucValues } from '../../core/ecuc/scanner';
import { buildDiffDocument } from '../../core/diff/diffModel';
import { semanticLineRanges } from '../../webview/monaco/semanticDiff';
import { buildDiffSyntheticDocuments } from '../../webview/monaco/synthetic';
import { fixtureText } from '../core/modelTestUtils';

function side(text: string) {
	const model = scanEcucValues(text);
	const index = buildNodeIndex(model);
	return { rows: buildRows(model).rows, rangeOf: (id: string) => index.byId.get(id)?.range };
}

function emptiedParentDocument() {
	const left = side(fixtureText('semantic/emptied-parent.left.arxml'));
	const right = side(fixtureText('semantic/emptied-parent.right.arxml'));
	return buildDiffDocument(
		{ name: 'left.arxml', path: '/work/left.arxml' },
		{ name: 'right.arxml', path: '/work/right.arxml' },
		left.rows,
		right.rows,
		left.rangeOf,
		right.rangeOf,
		undefined,
		{ semanticMatching: true }
	);
}

suite('semantic diff paint', () => {
	test('a removed subtree is left, an added one is right and parents stay context', () => {
		const document = emptiedParentDocument();
		const perSide = buildDiffSyntheticDocuments(document);
		const left = semanticLineRanges('left', document.rows, perSide.left.rowLine, perSide.left.foldingRanges);
		const right = semanticLineRanges('right', document.rows, perSide.right.rowLine, perSide.right.foldingRanges);

		const removedRow = document.rows.find((row) => row.status === 'removed' && row.left?.label === 'Moved');
		const addedRow = document.rows.find((row) => row.status === 'added' && row.right?.label === 'Moved');
		assert.ok(removedRow, 'the removed Moved row');
		assert.ok(addedRow, 'the added Moved row');

		const removedLine = perSide.left.rowLine.get(removedRow.key);
		const addedLine = perSide.right.rowLine.get(addedRow.key);
		assert.ok(removedLine !== undefined);
		assert.ok(addedLine !== undefined);

		const removedFold = perSide.left.foldingRanges.find((range) => range.startLine === removedLine);
		assert.ok(removedFold, 'the removed block folds');
		assert.deepStrictEqual(
			left.find((range) => range.className === 'arxml-sem-removed' && range.startLine === removedLine),
			{ side: 'left', startLine: removedLine, endLine: removedFold.endLine, className: 'arxml-sem-removed' }
		);
		assert.deepStrictEqual(
			right.find((range) => range.className === 'arxml-sem-added' && range.startLine === addedLine),
			{ side: 'right', startLine: addedLine, endLine: (perSide.right.foldingRanges.find((range) => range.startLine === addedLine)?.endLine ?? addedLine), className: 'arxml-sem-added' }
		);
		assert.strictEqual(right.some((range) => range.className === 'arxml-sem-removed'), false);
		assert.strictEqual(left.some((range) => range.className === 'arxml-sem-added'), false);

		const parentA = document.rows.find((row) => (row.left ?? row.right)?.label === 'ParentA');
		const parentB = document.rows.find((row) => (row.left ?? row.right)?.label === 'ParentB');
		assert.ok(parentA);
		assert.ok(parentB);
		for (const row of [parentA, parentB]) {
			const line = perSide.left.rowLine.get(row.key);
			assert.ok(line !== undefined);
			assert.ok(
				left.some((range) => range.className === 'arxml-sem-context' && range.startLine === line),
				'the paired parent header is context'
			);
		}
	});
});
