import * as assert from 'assert';
import { watchBootPhases } from '../../host/bootWatchdog';

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

suite('two-phase boot watchdog', () => {
	test('a page that never runs reports the script phase once', async () => {
		let script = 0;
		let ready = 0;
		watchBootPhases({ script: () => script++, ready: () => ready++ }, 5, 20);
		await sleep(30);
		assert.strictEqual(script, 1);
		assert.strictEqual(ready, 0);
	});

	test('a script that starts but never becomes ready reports the ready phase', async () => {
		let script = 0;
		let ready = 0;
		const boot = watchBootPhases({ script: () => script++, ready: () => ready++ }, 5, 10);
		boot.scriptStarted();
		await sleep(30);
		assert.strictEqual(script, 0);
		assert.strictEqual(ready, 1);
	});

	test('a ready editor reports neither phase', async () => {
		let warnings = 0;
		const boot = watchBootPhases({ script: () => warnings++, ready: () => warnings++ }, 5, 10);
		boot.scriptStarted();
		boot.ready();
		await sleep(30);
		assert.strictEqual(warnings, 0);
	});

	test('REC-01 progress while mounting restarts the ready phase instead of warning', async () => {
		let warnings = 0;
		const boot = watchBootPhases({ script: () => warnings++, ready: () => warnings++ }, 5, 15);
		boot.scriptStarted();
		await sleep(10);
		boot.progress();
		await sleep(10);
		boot.progress();
		await sleep(10);
		assert.strictEqual(warnings, 0);
		boot.ready();
		await sleep(20);
		assert.strictEqual(warnings, 0);
	});

	test('dispose cancels both phases', async () => {
		let warnings = 0;
		const boot = watchBootPhases({ script: () => warnings++, ready: () => warnings++ }, 5, 10);
		boot.dispose();
		await sleep(30);
		assert.strictEqual(warnings, 0);
	});
});
