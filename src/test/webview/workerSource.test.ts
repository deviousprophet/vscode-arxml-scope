import * as assert from 'assert';
import { loadWorkerSource } from '../../webview/monaco/workerSource';

suite('Monaco worker source', () => {
	test('returns the worker text', async () => {
		const source = await loadWorkerSource(
			'worker.js',
			(async () => new Response('self.onmessage = function () {};')) as typeof fetch
		);
		assert.strictEqual(source, 'self.onmessage = function () {};');
	});

	test('an HTTP failure falls back', async () => {
		const source = await loadWorkerSource(
			'worker.js',
			(async () => new Response('missing', { status: 404 })) as typeof fetch
		);
		assert.strictEqual(source, undefined);
	});

	test('a stalled fetch aborts within the timeout', async () => {
		let aborted = false;
		const stalled = (async (_uri: string, init?: RequestInit) => {
			await new Promise((_resolve, reject) => {
				init?.signal?.addEventListener('abort', () => {
					aborted = true;
					reject(new Error('aborted'));
				});
			});
			return new Response('');
		}) as typeof fetch;
		const source = await loadWorkerSource('worker.js', stalled, 20);
		assert.strictEqual(source, undefined);
		assert.strictEqual(aborted, true);
	});
});
