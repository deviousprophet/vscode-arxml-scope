/**
 * The page-side row batch store: out-of-order batches wait, stale revisions
 * are dropped, and nothing is installed before the sequence is complete.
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
	test('TREE-07 out-of-order batches wait for the gap and install once', () => {
		const store = new RowBatchStore();
		store.begin(4);
		assert.strictEqual(store.accept({ revision: 4, seq: 1, last: true, rows: [row('b')] }), undefined);
		const complete = store.accept({ revision: 4, seq: 0, last: false, rows: [row('a')] });
		assert.deepStrictEqual(
			complete?.map((entry) => entry.id),
			['a', 'b']
		);
		// The sequence is consumed; a duplicate or late batch is inert.
		assert.strictEqual(store.accept({ revision: 4, seq: 0, last: false, rows: [row('a')] }), undefined);
	});

	test('TREE-08 in-order batches accumulate across calls', () => {
		const store = new RowBatchStore();
		store.begin(7);
		assert.strictEqual(store.accept({ revision: 7, seq: 0, last: false, rows: [row('a')] }), undefined);
		assert.strictEqual(store.accept({ revision: 7, seq: 1, last: false, rows: [row('b')] }), undefined);
		const complete = store.accept({ revision: 7, seq: 2, last: true, rows: [row('c')] });
		assert.deepStrictEqual(
			complete?.map((entry) => entry.id),
			['a', 'b', 'c']
		);
	});

	test('TREE-09 an empty final batch completes an empty row store', () => {
		const store = new RowBatchStore();
		store.begin(2);
		assert.deepStrictEqual(store.accept({ revision: 2, seq: 0, last: true, rows: [] }), []);
	});

	test('TREE-10 a batch from an older revision is dropped', () => {
		const store = new RowBatchStore();
		store.begin(3);
		assert.strictEqual(store.accept({ revision: 2, seq: 0, last: true, rows: [row('old')] }), undefined);
		const complete = store.accept({ revision: 3, seq: 0, last: true, rows: [row('new')] });
		assert.deepStrictEqual(
			complete?.map((entry) => entry.id),
			['new']
		);
	});

	test('TREE-11 begin() drops an incomplete previous sequence', () => {
		const store = new RowBatchStore();
		store.begin(1);
		store.accept({ revision: 1, seq: 1, last: true, rows: [row('stale')] });
		store.begin(2);
		assert.strictEqual(store.accept({ revision: 1, seq: 0, last: false, rows: [row('stale')] }), undefined);
		const complete = store.accept({ revision: 2, seq: 0, last: true, rows: [row('fresh')] });
		assert.deepStrictEqual(
			complete?.map((entry) => entry.id),
			['fresh']
		);
	});
});
