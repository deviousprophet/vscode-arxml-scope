/**
 * Validation lifecycle: the status item and the pass are one owner. These tests
 * drive `ValidationService` with a controllable index so every terminal outcome
 * (published, incomplete, failed, disabled) and the coalescing rules are
 * exercised without an engine.
 */
import * as assert from 'assert';
import * as vscode from 'vscode';

import type { IndexElement } from '../../core/index/indexModel';
import { createWorkspaceView } from '../../core/index/workspaceView';
import type { EcucDiagnostic } from '../../core/validation/types';
import { validateWorkspaceSlices } from '../../core/validation/validate';
import type { ValidationBudget } from '../../core/validation/validate';
import type { IndexService } from '../../host/indexService';
import { ValidationService } from '../../host/validationService';
import { createFakeIndexService, fakeFile, FakeIndexService } from '../support/fakeIndexService';
import { sleep } from './testUtils';

const VALIDATION = 'arxmlScope.validation';

async function waitFor(what: string, predicate: () => boolean, timeoutMs = 5000): Promise<void> {
	const start = Date.now();
	while (!predicate()) {
		if (Date.now() - start > timeoutMs) {
			throw new Error(`timed out waiting for ${what}`);
		}
		await sleep(10);
	}
}

function serviceFor(fake: FakeIndexService): ValidationService {
	return new ValidationService(fake as unknown as IndexService);
}

async function setTimeBudget(value: number | undefined): Promise<void> {
	await vscode.workspace
		.getConfiguration(VALIDATION)
		.update('timeBudgetMs', value, vscode.ConfigurationTarget.Workspace);
}

/** Two identical modules make one same-path declaration diagnostic. */
function duplicateModules(file: string, path: string): IndexElement[] {
	return [0, 1].map((index) => ({
		kind: 'module' as const,
		path,
		file,
		range: { start: index, end: index + 1 },
	}));
}

function duplicateWorkspace(file: string, paths: number): { uri: string; elements: IndexElement[] } {
	const elements: IndexElement[] = [];
	for (let index = 0; index < paths; index++) {
		elements.push(...duplicateModules(file, `/Pack/Module${index}`));
	}
	return { uri: file, elements };
}

suite('validation lifecycle', () => {
	test('VALID-05 a notification storm publishes once and reruns once, then hides the spinner', async () => {
		const fake = createFakeIndexService();
		const service = serviceFor(fake);
		try {
			fake.notify();
			await waitFor('the first snapshot', () => fake.snapshotCalls === 1);
			for (let index = 0; index < 50; index++) {
				fake.notify();
			}
			fake.resolveNext([]);
			await waitFor('the coalesced rerun', () => fake.snapshotCalls === 2);
			fake.resolveNext([]);
			await waitFor('the service to settle', () => !service.isRunning);
			assert.strictEqual(fake.snapshotCalls, 2, 'a storm becomes one pass plus one rerun');
			assert.strictEqual(service.lastPass?.outcome, 'published');
			assert.ok(!service.statusText().includes('validating'), 'the spinner is hidden after settling');
		} finally {
			service.dispose();
		}
	});

	test('VALID-06 a superseded snapshot never overwrites the newer publication', async () => {
		const fake = createFakeIndexService();
		const service = serviceFor(fake);
		try {
			fake.notify();
			await waitFor('the first snapshot', () => fake.snapshotCalls === 1);
			fake.resolveNext([fakeFile('file:///a.arxml', duplicateModules('file:///a.arxml', '/Pack/A'))]);
			await waitFor('the first outcome', () => service.lastPass !== undefined);
			fake.revision++;
			fake.notify();
			await waitFor('the rerun snapshot', () => fake.snapshotCalls === 2);
			const newer = duplicateWorkspace('file:///b.arxml', 2);
			fake.resolveNext([fakeFile(newer.uri, newer.elements)]);
			await waitFor('the newer outcome', () => !service.isRunning);
			assert.strictEqual(service.lastPass?.outcome, 'published');
			assert.strictEqual(service.lastPass?.diagnostics, 2, 'the newer snapshot wins');
			assert.strictEqual(service.diagnosticsFor('file:///b.arxml').length, 2);
			assert.strictEqual(service.diagnosticsFor('file:///a.arxml').length, 0, 'the older publication is gone');
			assert.ok(!service.statusText().includes('validating'));
		} finally {
			service.dispose();
		}
	});

	test('VALID-07 the budget hook returns the diagnostics collected so far', () => {
		const workspace = duplicateWorkspace('file:///hooked.arxml', 1500);
		const view = createWorkspaceView([fakeFile(workspace.uri, workspace.elements)]);
		const budget: ValidationBudget = { expired: () => false, partial: [] as EcucDiagnostic[] };
		const iterator = validateWorkspaceSlices(view, undefined, 'auto', budget);
		const first = iterator.next();
		assert.strictEqual(first.done, false, 'the first slice yields');
		assert.ok(budget.partial.length > 0, 'the live accumulator exposes diagnostics mid-pass');
		budget.expired = () => true;
		const stopped = iterator.next();
		if (!stopped.done) {
			assert.fail('the pass should stop at the next slice boundary');
		}
		assert.strictEqual(stopped.value, budget.partial, 'the early return is the partial accumulator');
		assert.strictEqual(stopped.value.length, 1500);
		assert.strictEqual(budget.stopped, true, 'the generator marks the early stop');
	});

	test('VALID-08 a pass over the time budget settles as incomplete and hides the spinner', async () => {
		await setTimeBudget(1);
		const fake = createFakeIndexService();
		const service = serviceFor(fake);
		try {
			const large = duplicateWorkspace('file:///large.arxml', 5_000);
			fake.notify();
			await waitFor('the snapshot', () => fake.snapshotCalls === 1);
			fake.resolveNext([fakeFile(large.uri, large.elements)]);
			await waitFor('the pass to settle', () => !service.isRunning, 8000);
			assert.strictEqual(service.lastPass?.outcome, 'incomplete');
			assert.match(service.lastPass?.note ?? '', /time budget/);
			assert.ok(!service.statusText().includes('validating'), 'the spinner is hidden');
		} finally {
			service.dispose();
			await setTimeBudget(undefined);
		}
	});

	test('VALID-09 a rejected snapshot records the failure and hides the spinner', async () => {
		const fake = createFakeIndexService();
		const service = serviceFor(fake);
		try {
			fake.notify();
			await waitFor('the snapshot', () => fake.snapshotCalls === 1);
			fake.rejectNext(new Error('workspace.snapshot timed out after 30000 ms'));
			await waitFor('the failed outcome', () => !service.isRunning);
			assert.strictEqual(service.lastPass?.outcome, 'failed');
			assert.match(service.lastPass?.error ?? '', /timed out/);
			assert.ok(!service.statusText().includes('validating'), 'the spinner is hidden');
			assert.strictEqual(service.diagnosticsFor('file:///a.arxml').length, 0, 'the collection stays untouched');
		} finally {
			service.dispose();
		}
	});

	test('VALID-10 an empty workspace publishes cleanly and does not busy-loop', async () => {
		const fake = createFakeIndexService();
		const service = serviceFor(fake);
		try {
			fake.notify();
			await waitFor('the snapshot', () => fake.snapshotCalls === 1);
			fake.resolveNext([]);
			await waitFor('the published outcome', () => !service.isRunning);
			assert.strictEqual(service.lastPass?.outcome, 'published');
			assert.strictEqual(service.lastPass?.diagnostics, 0);
			const calls = fake.snapshotCalls;
			await sleep(700);
			assert.strictEqual(fake.snapshotCalls, calls, 'an idle workspace does not reschedule a pass');
			assert.strictEqual(fake.idleCalls, 1, 'the index is asked to settle once per pass');
		} finally {
			service.dispose();
		}
	});

	test('VALID-11 a busy index defers without snapshotAsync and retries on completion', async () => {
		const fake = createFakeIndexService();
		const service = serviceFor(fake);
		try {
			const workspace = duplicateWorkspace('file:///busy.arxml', 1);
			fake.notify();
			await waitFor('the published snapshot', () => fake.snapshotCalls === 1);
			fake.resolveNext([fakeFile(workspace.uri, workspace.elements)]);
			await waitFor('the published outcome', () => !service.isRunning);
			assert.strictEqual(service.lastPass?.outcome, 'published');
			const diagnostics = service.diagnosticsFor(workspace.uri).length;

			fake.synced = false;
			fake.revision++;
			fake.notify();
			await waitFor('the deferred outcome', () => !service.isRunning && service.lastPass?.outcome === 'incomplete');
			assert.strictEqual(fake.snapshotCalls, 1, 'no snapshot is queued behind the busy build');
			assert.strictEqual(service.lastPass?.deferred, true);
			assert.match(service.lastPass?.note ?? '', /waiting for index/);
			assert.match(service.statusText(), /waiting for index/);
			assert.strictEqual(service.diagnosticsFor(workspace.uri).length, diagnostics, 'previous diagnostics stay');

			fake.synced = true;
			fake.revision++;
			fake.notify();
			await waitFor('the retried snapshot', () => fake.snapshotCalls === 2);
			fake.resolveNext([fakeFile(workspace.uri, workspace.elements)]);
			await waitFor('the published outcome', () => !service.isRunning);
			assert.strictEqual(service.lastPass?.outcome, 'published');
		} finally {
			service.dispose();
		}
	});

	test('VALID-14 an incomplete rebuild defers validation until every window completes', async () => {
		const fake = createFakeIndexService();
		fake.rebuildIncomplete = true;
		const service = serviceFor(fake);
		try {
			await waitFor('the deferred outcome', () => !service.isRunning && service.lastPass?.outcome === 'incomplete');
			assert.strictEqual(fake.snapshotCalls, 0, 'an incomplete windowed build is never snapshotted');
			assert.strictEqual(fake.idleCalls, 0, 'validation does not wait on a build mid-window');
			assert.strictEqual(service.lastPass?.deferred, true);
			assert.match(service.statusText(), /waiting for index/);

			fake.rebuildIncomplete = false;
			fake.revision++;
			fake.notify();
			await waitFor('the completed snapshot', () => fake.snapshotCalls === 1);
			fake.resolveNext([]);
			await waitFor('the published outcome', () => !service.isRunning);
			assert.strictEqual(service.lastPass?.outcome, 'published');
		} finally {
			service.dispose();
		}
	});

	test('VALID-13 a complete pass is gated by index revision and validation config', async () => {
		const fake = createFakeIndexService();
		const service = serviceFor(fake);
		try {
			const workspace = duplicateWorkspace('file:///gate.arxml', 1);
			fake.notify();
			await waitFor('the snapshot', () => fake.snapshotCalls === 1);
			fake.resolveNext([fakeFile(workspace.uri, workspace.elements)]);
			await waitFor('the published outcome', () => !service.isRunning);
			assert.strictEqual(fake.snapshotCalls, 1);

			fake.notify();
			await sleep(450);
			assert.strictEqual(fake.snapshotCalls, 1, 'the same revision and config are a no-op');

			fake.revision++;
			fake.notify();
			await waitFor('the revision snapshot', () => fake.snapshotCalls === 2);
			fake.resolveNext([fakeFile(workspace.uri, workspace.elements)]);
			await waitFor('the published outcome', () => !service.isRunning);

			await setTimeBudget(12345);
			try {
				await waitFor('the config snapshot', () => fake.snapshotCalls === 3);
				fake.resolveNext([fakeFile(workspace.uri, workspace.elements)]);
				await waitFor('the published outcome', () => !service.isRunning);
			} finally {
				await setTimeBudget(undefined);
			}
		} finally {
			service.dispose();
		}
	});

	test('VALID-12 the Show Validation Status report carries state, counts and the last outcome', async () => {
		const fake = createFakeIndexService();
		const service = serviceFor(fake);
		try {
			const workspace = duplicateWorkspace('file:///status.arxml', 1);
			fake.notify();
			await waitFor('the snapshot', () => fake.snapshotCalls === 1);
			fake.resolveNext([fakeFile(workspace.uri, workspace.elements)]);
			await waitFor('the published outcome', () => !service.isRunning);
			const report = service.statusReport();
			assert.match(report, /state: idle/);
			assert.match(report, /last outcome: published/);
			assert.match(report, /files: 1/);
			assert.match(report, /elements: 2/);
			assert.match(report, /diagnostics: 1/);
			assert.match(report, /runsSinceActivation: 1/);
		} finally {
			service.dispose();
		}
	});

	test('VALID-15 demand file diagnostics are published before background files', async () => {
		const fake = createFakeIndexService();
		const service = serviceFor(fake);
		try {
			const demandUri = 'file:///demand.arxml';
			fake.demandFiles.add(demandUri);
			const demand = { uri: demandUri, elements: duplicateModules(demandUri, '/Pack/Demand/Module') };
			const background = ['file:///bg1.arxml', 'file:///bg2.arxml'].map((uri, index) => ({
				uri,
				elements: duplicateModules(uri, `/Pack/Background${index}/Module`)
			}));
			fake.notify();
			await waitFor('the snapshot', () => fake.snapshotCalls === 1);
			// Discovery order puts the demand file last; the pass still processes and
			// publishes it first.
			fake.resolveNext([
				...background.map((workspace) => fakeFile(workspace.uri, workspace.elements)),
				fakeFile(demand.uri, demand.elements)
			]);
			await waitFor('the published outcome', () => !service.isRunning);
			assert.ok(service.diagnosticsFor(demandUri).length > 0, 'the demand file has diagnostics');
			const order = service.lastPublishedFiles();
			assert.strictEqual(order.length, 3);
			assert.strictEqual(order[0], demandUri, `demand file published first: ${order.join(',')}`);
			assert.deepStrictEqual(order.slice(1), ['file:///bg1.arxml', 'file:///bg2.arxml']);
		} finally {
			service.dispose();
		}
	});
});
