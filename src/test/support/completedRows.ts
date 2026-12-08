/**
 * Reassembles the rows a stub panel received from `documentRows` messages.
 *
 * The host posts bounded batches; a test asserts on the last complete
 * sequence. This is the single reader shared by the extension tests so the
 * batch rule (revision scoping, out-of-order arrival, the `last` marker) is
 * written once.
 */

interface BatchMessage {
	type?: string;
	revision?: number;
	seq?: number;
	last?: boolean;
	rows?: readonly unknown[];
}

function isBatch(message: BatchMessage): boolean {
	return message.type === 'documentRows' && typeof message.seq === 'number';
}

/** The revision of the most recent `document` message, if the stub captured one. */
function documentRevision(messages: readonly BatchMessage[]): number | undefined {
	for (let index = messages.length - 1; index >= 0; index--) {
		if (messages[index].type === 'document') {
			return (messages[index] as { document?: { revision?: number } }).document?.revision;
		}
	}
	return undefined;
}

/** Index of the last batch marked `last`, or `-1`. */
function lastMarkedIndex(batches: readonly BatchMessage[]): number {
	for (let index = batches.length - 1; index >= 0; index--) {
		if (batches[index].last === true) {
			return index;
		}
	}
	return -1;
}

function batchRows(batch: BatchMessage): readonly unknown[] {
	return batch.rows ?? [];
}

/** The newest batch for each sequence number at or before `lastAt`. */
function batchesBySequence(batches: readonly BatchMessage[], lastAt: number): Map<number, readonly unknown[]> {
	const bySequence = new Map<number, readonly unknown[]>();
	for (let index = lastAt; index >= 0; index--) {
		const batch = batches[index];
		const seq = batch.seq as number;
		if (!bySequence.has(seq)) {
			bySequence.set(seq, batchRows(batch));
		}
		if (seq === 0) {
			break;
		}
	}
	return bySequence;
}

function orderedRows<T>(bySequence: Map<number, readonly unknown[]>): T[] {
	return [...bySequence.entries()]
		.sort(([left], [right]) => left - right)
		.flatMap(([, rows]) => rows) as T[];
}

/**
 * The rows of the last complete batch sequence in `messages`. `revision`
 * overrides the revision taken from the last `document` message.
 */
export function completedRows<T>(messages: readonly unknown[], revision?: number): T[] {
	const all = messages as BatchMessage[];
	const batches = all.filter(isBatch);
	const scope = revision ?? documentRevision(all);
	const candidates = scope === undefined ? batches : batches.filter((batch) => batch.revision === scope);
	const lastAt = lastMarkedIndex(candidates);
	if (lastAt < 0) {
		return [];
	}
	const marked = candidates[lastAt].revision;
	const sequence = candidates.filter((batch) => batch.revision === marked);
	return orderedRows<T>(batchesBySequence(sequence, lastMarkedIndex(sequence)));
}
