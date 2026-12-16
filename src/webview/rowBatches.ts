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
}

/** Newly drained contiguous prefix rows and whether that prefix reaches `last`. */
export interface RowBatchAcceptance {
	rows: EcucRow[];
	complete: boolean;
}

/** Stores one batch; the caller only passes a batch it has not seen before. */
function storeBatch(sequence: Sequence, batch: RowBatch): void {
	sequence.batches.set(batch.seq, batch.rows);
	if (batch.last) {
		sequence.last = batch.seq;
	}
}

/** Drains every contiguous batch starting at `sequence.next`, or `undefined` when none. */
function drainBatches(sequence: Sequence): EcucRow[] | undefined {
	let drained = false;
	const rows: EcucRow[] = [];
	while (sequence.batches.has(sequence.next)) {
		rows.push(...(sequence.batches.get(sequence.next) ?? []));
		sequence.batches.delete(sequence.next);
		sequence.next++;
		drained = true;
	}
	return drained ? rows : undefined;
}

/** True once the contiguous prefix reaches the batch marked `last`. */
function isComplete(sequence: Sequence): boolean {
	return sequence.last >= 0 && sequence.next > sequence.last;
}

export class RowBatchStore {
	private sequence: Sequence | undefined;

	/** Starts a store for `revision`, dropping any previous sequence. */
	begin(revision: number): void {
		this.sequence = { revision, next: 0, last: -1, batches: new Map() };
	}

	/**
	 * Accepts one batch. Returns the newly drained contiguous prefix rows and
	 * whether that prefix completes the sequence; `undefined` when stale,
	 * duplicate, or still waiting for an earlier batch.
	 */
	accept(batch: RowBatch): RowBatchAcceptance | undefined {
		const sequence = this.current(batch);
		if (sequence === undefined) {
			return undefined;
		}
		storeBatch(sequence, batch);
		const rows = drainBatches(sequence);
		if (rows === undefined) {
			return undefined;
		}
		const complete = isComplete(sequence);
		if (complete) {
			this.sequence = undefined;
		}
		return { rows, complete };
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
