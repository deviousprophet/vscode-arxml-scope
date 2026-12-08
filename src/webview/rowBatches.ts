/**
 * Revision-scoped row store for the editor page.
 *
 * The host posts rows in bounded batches. A batch may arrive early or late;
 * the store installs nothing until the contiguous sequence from 0 through the
 * batch marked `last` is complete, and drops every batch from another
 * revision. This is the page half of design D3.
 */
import type { EcucRow } from '../core/ecuc/renderRows';

interface RowBatch {
	revision: number;
	seq: number;
	last: boolean;
	rows: EcucRow[];
}

interface Sequence {
	revision: number;
	next: number;
	last: number;
	batches: Map<number, EcucRow[]>;
	/** Every contiguous row accepted so far, across calls. */
	rows: EcucRow[];
}

/** Stores one batch; the caller only passes a batch it has not seen before. */
function storeBatch(sequence: Sequence, batch: RowBatch): void {
	sequence.batches.set(batch.seq, batch.rows);
	if (batch.last) {
		sequence.last = batch.seq;
	}
}

/** Appends every contiguous batch starting at `sequence.next`. */
function drainBatches(sequence: Sequence): void {
	while (sequence.batches.has(sequence.next)) {
		sequence.rows.push(...(sequence.batches.get(sequence.next) ?? []));
		sequence.batches.delete(sequence.next);
		sequence.next++;
	}
}

/** True once the contiguous prefix reaches the batch marked `last`. */
function isComplete(sequence: Sequence): boolean {
	return sequence.last >= 0 && sequence.next > sequence.last;
}

export class RowBatchStore {
	private sequence: Sequence | undefined;

	/** Starts a store for `revision`, dropping any previous sequence. */
	begin(revision: number): void {
		this.sequence = { revision, next: 0, last: -1, batches: new Map(), rows: [] };
	}

	/**
	 * Accepts one batch. Returns the complete row list once the contiguous
	 * sequence ends at the batch marked `last`; otherwise `undefined`.
	 */
	accept(batch: RowBatch): EcucRow[] | undefined {
		const sequence = this.current(batch);
		if (sequence === undefined) {
			return undefined;
		}
		storeBatch(sequence, batch);
		drainBatches(sequence);
		if (!isComplete(sequence)) {
			return undefined;
		}
		this.sequence = undefined;
		return sequence.rows;
	}

	/** The open sequence this batch belongs to, or `undefined` when it is stale or a duplicate. */
	private current(batch: RowBatch): Sequence | undefined {
		const sequence = this.sequence;
		if (sequence === undefined || sequence.revision !== batch.revision) {
			return undefined;
		}
		return sequence.batches.has(batch.seq) ? undefined : sequence;
	}
}
