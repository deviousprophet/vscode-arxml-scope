import * as assert from 'assert';
import type { EcucRow } from '../../core/ecuc/renderRows';
import { StreamRowsScheduler } from '../../webview/streamRows';

function row(index: number): EcucRow {
	return { id: `row-${index}`, label: `P${index}` } as EcucRow;
}

interface ManualSchedule {
	scheduler: StreamRowsScheduler;
	apply: Array<{ rows: number[]; complete: boolean; at: number }>;
	pendingDelays: number[];
	runNext(): number | undefined;
	setPaused(paused: boolean): void;
	readonly cancellations: number;
}

function manualScheduler(maxRowsPerSlice = 2): ManualSchedule {
	let paused = false;
	let nextId = 1;
	let cancellations = 0;
	const tasks = new Map<number, { callback: () => void; delayMs: number }>();
	const apply: ManualSchedule['apply'] = [];
	const pendingDelays: number[] = [];
	let clock = 0;
	const manual: ManualSchedule = {
		scheduler: undefined as unknown as StreamRowsScheduler,
		apply,
		pendingDelays,
		runNext() {
			const first = tasks.entries().next();
			if (first.done) {
				return undefined;
			}
			const [id, task] = first.value;
			tasks.delete(id);
			clock += task.delayMs;
			task.callback();
			return task.delayMs;
		},
		setPaused(next) {
			paused = next;
		},
		get cancellations() {
			return cancellations;
		}
	};
	manual.scheduler = new StreamRowsScheduler({
		apply(rows, complete) {
			apply.push({ rows: rows.map((candidate) => Number(candidate.label.slice(1))), complete, at: clock });
		},
		shouldPause: () => paused,
		maxRowsPerSlice,
		schedule(callback, delayMs) {
			const id = nextId++;
			pendingDelays.push(delayMs);
			tasks.set(id, { callback, delayMs });
			return () => {
				if (tasks.delete(id)) {
					cancellations += 1;
				}
			};
		}
	});
	return manual;
}

suite('stream rows scheduler', () => {
	test('REC-47 coalesces enqueued batches into bounded slices and marks only the final slice complete', () => {
		const manual = manualScheduler(2);
		manual.scheduler.enqueue([row(0), row(1)], false);
		manual.scheduler.enqueue([row(2), row(3), row(4)], true);
		assert.strictEqual(manual.scheduler.hasPending, true);
		assert.strictEqual(manual.scheduler.pendingRowCount, 5);

		manual.runNext();
		assert.deepStrictEqual(manual.apply, [{ rows: [0, 1], complete: false, at: 0 }]);
		manual.runNext();
		assert.deepStrictEqual(manual.apply[1], { rows: [2, 3], complete: false, at: 0 });
		manual.runNext();
		assert.deepStrictEqual(manual.apply[2], { rows: [4], complete: true, at: 0 });
		assert.strictEqual(manual.scheduler.hasPending, false);
	});

	test('REC-48 pauses while editing and resumes with a delayed retry without dropping rows', () => {
		const manual = manualScheduler(5);
		manual.setPaused(true);
		manual.scheduler.enqueue([row(0), row(1)], true);
		manual.runNext();
		assert.deepStrictEqual(manual.apply, []);
		assert.strictEqual(manual.pendingDelays.at(-1), 50);
		manual.setPaused(false);
		manual.runNext();
		assert.deepStrictEqual(manual.apply, [{ rows: [0, 1], complete: true, at: 50 }]);
	});

	test('REC-49 discard cancels queued work and the scheduled callback', () => {
		const manual = manualScheduler();
		manual.scheduler.enqueue([row(0)], true);
		const before = manual.cancellations;
		manual.scheduler.discard();
		assert.strictEqual(manual.scheduler.hasPending, false);
		assert.strictEqual(manual.cancellations, before + 1);
		assert.strictEqual(manual.runNext(), undefined);
		assert.deepStrictEqual(manual.apply, []);
	});

	test('REC-50 flushThrough applies only enough queued slices for a row-indexed operation', () => {
		const manual = manualScheduler(2);
		const applied: number[] = [];
		manual.scheduler.enqueue([row(0), row(1), row(2), row(3), row(4)], true);
		manual.scheduler.flushThrough(() => {
			applied.push(...(manual.apply.at(-1)?.rows ?? []));
			return applied.length >= 3;
		});
		assert.deepStrictEqual(manual.apply, [
			{ rows: [0, 1], complete: false, at: 0 },
			{ rows: [2, 3], complete: false, at: 0 }
		]);
		assert.strictEqual(manual.scheduler.pendingRowCount, 1);
		manual.runNext();
		assert.deepStrictEqual(manual.apply[2], { rows: [4], complete: true, at: 0 });
	});
});
