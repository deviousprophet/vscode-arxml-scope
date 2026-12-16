/**
 * The page-side row batch store: out-of-order batches wait, stale revisions
 * are dropped, and contiguous prefixes drain incrementally until complete.
 */
import * as assert from 'assert';

import type { EcucRow } from '../../core/ecuc/renderRows';
import { RowBatchStore } from '../../webview/rowBatches';

function row(id: string): EcucRow {
	return {
		id,
		kind: 'parameter',
		level: 1,
		parentId: null,
		subtreeSize: 1,
		posinset: 1,
		setsize: 1,
		hasChildren: false,
		label: id,
		definitionRef: '',
		title: '',
		meta: [],
		haystack: ''
	};
}

suite('row batch store', () => {
	test('TREE-07 out-of-order batches wait for the gap and drain once it closes', () => {
		const store = new RowBatchStore();
		store.begin(4);
		assert.strictEqual(store.accept({ revision: 4, seq: 1, last: true, rows: [row('b')] }), undefined);
		const complete = store.accept({ revision: 4, seq: 0, last: false, rows: [row('a')] });
		assert.deepStrictEqual(
			complete?.rows.map((entry) => entry.id),
			['a', 'b']
		);
		assert.strictEqual(complete?.complete, true);
		// The sequence is consumed; a duplicate or late batch is inert.
		assert.strictEqual(store.accept({ revision: 4, seq: 0, last: false, rows: [row('a')] }), undefined);
	});

	test('TREE-08 in-order batches drain one prefix per call', () => {
		const store = new RowBatchStore();
		store.begin(7);
		const first = store.accept({ revision: 7, seq: 0, last: false, rows: [row('a')] });
		assert.deepStrictEqual(
			first?.rows.map((entry) => entry.id),
			['a']
		);
		assert.strictEqual(first?.complete, false);
		const second = store.accept({ revision: 7, seq: 1, last: false, rows: [row('b')] });
		assert.deepStrictEqual(
			second?.rows.map((entry) => entry.id),
			['b']
		);
		assert.strictEqual(second?.complete, false);
		const third = store.accept({ revision: 7, seq: 2, last: true, rows: [row('c')] });
		assert.deepStrictEqual(
			third?.rows.map((entry) => entry.id),
			['c']
		);
		assert.strictEqual(third?.complete, true);
	});

	test('TREE-09 an empty final batch completes an empty row store', () => {
		const store = new RowBatchStore();
		store.begin(2);
		assert.deepStrictEqual(store.accept({ revision: 2, seq: 0, last: true, rows: [] }), {
			rows: [],
			complete: true
		});
	});

	test('TREE-10 a batch from an older revision is dropped', () => {
		const store = new RowBatchStore();
		store.begin(3);
		assert.strictEqual(store.accept({ revision: 2, seq: 0, last: true, rows: [row('old')] }), undefined);
		const complete = store.accept({ revision: 3, seq: 0, last: true, rows: [row('new')] });
		assert.deepStrictEqual(
			complete?.rows.map((entry) => entry.id),
			['new']
		);
		assert.strictEqual(complete?.complete, true);
	});

	test('TREE-11 begin() drops an incomplete previous sequence', () => {
		const store = new RowBatchStore();
		store.begin(1);
		store.accept({ revision: 1, seq: 1, last: true, rows: [row('stale')] });
		store.begin(2);
		assert.strictEqual(store.accept({ revision: 1, seq: 0, last: false, rows: [row('stale')] }), undefined);
		const complete = store.accept({ revision: 2, seq: 0, last: true, rows: [row('fresh')] });
		assert.deepStrictEqual(
			complete?.rows.map((entry) => entry.id),
			['fresh']
		);
		assert.strictEqual(complete?.complete, true);
	});
});
