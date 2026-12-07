/**
 * Revision-scoped row store for the editor page.
 *
 * The host posts rows in bounded batches. A batch may arrive early or late;
 * the store installs nothing until the contiguous sequence from 0 through the
 * batch marked `last` is complete, and drops every batch from another
 * revision. This is the page half of design D3.
 */
import type { EcucRow } from '../core/ecuc/renderRows';

export interface RowBatch {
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

export class RowBatchStore {
	private sequence: Sequence | undefined;

	/** Starts a store for `revision`, dropping any previous sequence. */
	begin(revision: number): void {
		this.sequence = { revision, next: 0, last: -1, batches: new Map() };
	}

	/**
	 * Accepts one batch. Returns the complete row list once the contiguous
	 * sequence ends at the batch marked `last`; otherwise `undefined`.
	 */
	accept(batch: RowBatch): EcucRow[] | undefined {
		const sequence = this.sequence;
		if (sequence === undefined || batch.revision !== sequence.revision) {
			return undefined;
		}
		if (sequence.batches.has(batch.seq)) {
			return undefined;
		}
		sequence.batches.set(batch.seq, batch.rows);
		if (batch.last) {
			sequence.last = batch.seq;
		}
		const complete: EcucRow[] = [];
		while (sequence.batches.has(sequence.next)) {
			complete.push(...(sequence.batches.get(sequence.next) ?? []));
			sequence.batches.delete(sequence.next);
			sequence.next++;
		}
		if (sequence.last < 0 || sequence.next <= sequence.last) {
			return undefined;
		}
		this.sequence = undefined;
		return complete;
	}
}
