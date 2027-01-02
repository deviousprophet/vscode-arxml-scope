import type { EcucRow } from '../core/ecuc/renderRows';

export interface StreamRowsSchedulerOptions {
	/** Apply one coalesced slice. `complete` is true only on the final non-empty/empty flush. */
	apply(rows: EcucRow[], complete: boolean): void;
	/** True while an active local edit/composition must not be interrupted by stream appends. */
	shouldPause?(): boolean;
	/** Schedule a slice (animation frame in the page; manual timer in tests). Returns a canceller. */
	schedule(callback: () => void, delayMs: number): () => void;
	maxRowsPerSlice?: number;
	pauseRetryMs?: number;
}

/**
 * Coalesces streamed `documentRows` batches into bounded, pause-aware slices.
 * The queue keeps the row/increment order intact; only the timing and grouping
 * of the UI application changes.
 */
export class StreamRowsScheduler {
	private readonly pendingRows: EcucRow[] = [];
	private pendingComplete = false;
	private cancelScheduled: (() => void) | undefined;

	constructor(private readonly options: StreamRowsSchedulerOptions) {}

	get hasPending(): boolean {
		return this.pendingRows.length > 0 || this.pendingComplete;
	}

	get pendingRowCount(): number {
		return this.pendingRows.length;
	}

	enqueue(rows: readonly EcucRow[], complete: boolean): void {
		if (rows.length > 0) {
			this.pendingRows.push(...rows);
		}
		if (complete) {
			this.pendingComplete = true;
		}
		this.schedule(0);
	}

	discard(): void {
		this.pendingRows.length = 0;
		this.pendingComplete = false;
		this.cancel();
	}

	/**
	 * Apply slices synchronously until `isDone()` is true or the queue empties.
	 * Used when a row-indexed patch/selection needs rows that are still queued.
	 */
	flushThrough(isDone: () => boolean): void {
		this.cancel();
		while (!isDone() && this.hasPending) {
			if (!this.applyOneSlice(true)) {
				break;
			}
		}
		this.schedule(0);
	}

	private cancel(): void {
		const cancel = this.cancelScheduled;
		this.cancelScheduled = undefined;
		cancel?.();
	}

	private schedule(delayMs: number): void {
		if (this.cancelScheduled !== undefined || !this.hasPending) {
			return;
		}
		let cancelled = false;
		const cancel = this.options.schedule(() => {
			if (cancelled) {
				return;
			}
			this.cancelScheduled = undefined;
			this.run();
		}, delayMs);
		this.cancelScheduled = () => {
			cancelled = true;
			cancel();
		};
	}

	private run(): void {
		if (this.options.shouldPause?.()) {
			this.schedule(this.options.pauseRetryMs ?? 50);
			return;
		}
		this.applyOneSlice(false);
		this.schedule(0);
	}

	private applyOneSlice(force: boolean): boolean {
		if (!this.hasPending || (!force && this.options.shouldPause?.())) {
			return false;
		}
		const limit = Math.max(1, this.options.maxRowsPerSlice ?? 2000);
		const rows = this.pendingRows.splice(0, limit);
		const complete = this.pendingComplete && this.pendingRows.length === 0;
		if (complete) {
			this.pendingComplete = false;
		}
		this.options.apply(rows, complete);
		return true;
	}
}
