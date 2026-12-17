import * as assert from 'assert';
import { readFileSync } from 'fs';
import { join } from 'path';

import type { FindMatch, FindOptions } from '../../core/searchModel';
import { installFindBridge } from '../../webview/monaco/findBridge';
import {
	FIND_HINT_MS,
	FIND_TIMEOUT_MS,
	FindRequestLifecycle
} from '../../webview/monaco/findRequestLifecycle';

const OPTIONS: FindOptions = { caseSensitive: false, wholeWord: false, regex: false };

interface PostedFind {
	requestId: number;
	query: string;
	options: FindOptions;
}

interface FakeTimer {
	id: number;
	at: number;
	callback: () => void;
	cancelled: boolean;
}

function fakeTimers(): { advance(ms: number): void; restore(): void } {
	const savedSetTimeout = global.setTimeout;
	const savedClearTimeout = global.clearTimeout;
	let now = 0;
	let nextId = 1;
	const timers: FakeTimer[] = [];
	global.setTimeout = ((callback: () => void, delay?: number) => {
		const timer: FakeTimer = { id: nextId++, at: now + (delay ?? 0), callback, cancelled: false };
		timers.push(timer);
		return timer as unknown as ReturnType<typeof setTimeout>;
	}) as typeof setTimeout;
	global.clearTimeout = ((handle: FakeTimer | undefined) => {
		if (handle !== undefined) {
			handle.cancelled = true;
		}
	}) as typeof clearTimeout;
	return {
		advance(ms: number): void {
			const target = now + ms;
			for (;;) {
				const due = timers
					.filter((timer) => !timer.cancelled && timer.at <= target)
					.sort((left, right) => left.at - right.at || left.id - right.id)[0];
				if (due === undefined) {
					break;
				}
				now = Math.max(now, due.at);
				due.cancelled = true;
				due.callback();
			}
			now = target;
		},
		restore(): void {
			global.setTimeout = savedSetTimeout;
			global.clearTimeout = savedClearTimeout;
		}
	};
}

function pageCode() {
	const posts: PostedFind[] = [];
	const errors: string[] = [];
	const hints: string[] = [];
	const refreshes: Array<{ query: string; options: FindOptions }> = [];
	let revision = 0;
	const lifecycle = new FindRequestLifecycle<FindMatch>({
		toMatches: (result, error) => (error === undefined ? result.matches : []),
		post: (requestId, query, options) => posts.push({ requestId, query, options }),
		refresh: (query, options) => refreshes.push({ query, options }),
		reportError: (message) => errors.push(message),
		reportHint: () => hints.push('still searching'),
		currentRevision: () => revision
	});
	const model = {
		findMatches: (..._args: unknown[]) => [] as unknown[],
		findNextMatch: (..._args: unknown[]) => null,
		findPreviousMatch: (..._args: unknown[]) => null
	};
	installFindBridge(model as never, {
		options: (isRegex, matchCase, wordSeparators) => ({
			caseSensitive: matchCase,
			wholeWord: wordSeparators !== null,
			regex: isRegex
		}),
		matches: (query, options) => lifecycle.matches(query, options) as never,
		request: (query, options) => lifecycle.request(query, options)
	});
	return {
		lifecycle,
		model,
		posts,
		errors,
		hints,
		refreshes,
		find(query: string): unknown[] {
			return model.findMatches(query, null, false, false, null, false, 100) as unknown[];
		},
		setRevision(next: number): void {
			revision = next;
		}
	};
}

function match(rowId: string): FindMatch {
	return { rowId, field: 'value', start: 0, end: 1, replaceable: true };
}

suite('find request lifecycle', () => {
	test('REC-35 a dropped host answer reaches the deadline and the same query posts again', () => {
		const clock = fakeTimers();
		try {
			const page = pageCode();
			page.find('alpha');
			assert.strictEqual(page.posts.length, 1);
			assert.strictEqual(page.lifecycle.pendingCount(), 1);
			page.find('alpha');
			assert.strictEqual(page.posts.length, 1, 'a pending query is not posted twice');

			clock.advance(FIND_HINT_MS);
			assert.deepStrictEqual(page.hints, ['still searching']);
			assert.deepStrictEqual(page.errors, []);

			clock.advance(FIND_TIMEOUT_MS - FIND_HINT_MS);
			assert.strictEqual(page.lifecycle.pendingCount(), 0, 'the deadline releases the key');
			assert.deepStrictEqual(page.errors, ['Search timed out'], 'the deadline reports one message');
			assert.strictEqual(page.hints.length, 1, 'the hint fires once per request');

			page.find('alpha');
			assert.strictEqual(page.posts.length, 2, 'the same query can be asked again');
			assert.notStrictEqual(page.posts[1].requestId, page.posts[0].requestId);
			assert.strictEqual(page.lifecycle.pendingCount(), 1);
		} finally {
			clock.restore();
		}
	});

	test('REC-36 a host answer settles once, caches the outcome and ignores a late duplicate', () => {
		const clock = fakeTimers();
		try {
			const page = pageCode();
			page.find('beta');
			const request = page.posts[0];
			page.lifecycle.applyResult(request.requestId, { matches: [], total: 0, limited: false }, 'engine failed');
			assert.strictEqual(page.lifecycle.pendingCount(), 0);
			assert.deepStrictEqual(page.errors, ['engine failed']);
			assert.deepStrictEqual(page.refreshes, [{ query: 'beta', options: OPTIONS }]);

			page.lifecycle.applyResult(
				request.requestId,
				{ matches: [match('row-1')], total: 1, limited: false }
			);
			assert.strictEqual(page.refreshes.length, 1, 'a late duplicate is ignored');
			assert.strictEqual(page.errors.length, 1);
			assert.deepStrictEqual(page.find('beta'), [], 'a failed result is a definitive empty answer');
			assert.strictEqual(page.posts.length, 1);

			clock.advance(FIND_TIMEOUT_MS);
			assert.deepStrictEqual(page.hints, [], 'a settled request cancels its hint');
			assert.strictEqual(page.errors.length, 1, 'a settled request cancels its deadline');
		} finally {
			clock.restore();
		}
	});

	test('REC-37 a cached match answer avoids a repeat request until invalidation', () => {
		const clock = fakeTimers();
		try {
			const page = pageCode();
			page.find('gamma');
			page.lifecycle.applyResult(page.posts[0].requestId, {
				matches: [match('row-2')],
				total: 1,
				limited: false
			});
			assert.deepStrictEqual(page.find('gamma'), [match('row-2')]);
			assert.strictEqual(page.posts.length, 1);
			page.lifecycle.invalidate();
			page.find('gamma');
			assert.strictEqual(page.posts.length, 2, 'invalidation allows a fresh ask');
		} finally {
			clock.restore();
		}
	});

	test('REC-38 invalidation clears every pending timer', () => {
		const clock = fakeTimers();
		try {
			const page = pageCode();
			page.find('delta');
			page.lifecycle.invalidate();
			assert.strictEqual(page.lifecycle.pendingCount(), 0);
			clock.advance(FIND_TIMEOUT_MS);
			assert.deepStrictEqual(page.hints, []);
			assert.deepStrictEqual(page.errors, []);
		} finally {
			clock.restore();
		}
	});

	test('REC-39 20 consecutive queries each end in matches or a definitive zero', () => {
		const clock = fakeTimers();
		try {
			const page = pageCode();
			let expectedPosts = 0;
			let expectedErrors = 0;
			for (let index = 1; index <= 20; index += 1) {
				const query = `query-${index}`;
				page.find(query);
				expectedPosts += 1;
				assert.strictEqual(page.posts.length, expectedPosts);
				const first = page.posts[page.posts.length - 1];
				const error = index % 5 === 0 ? 'engine unavailable' : undefined;
				if (error !== undefined) {
					expectedErrors += 1;
				}
				page.lifecycle.applyResult(
					first.requestId,
					{
						matches: index % 2 === 0 ? [match(`row-${index}`)] : [],
						total: index % 2 === 0 ? 1 : 0,
						limited: false
					},
					error
				);
				assert.strictEqual(page.lifecycle.pendingCount(), 0, `${query} settled before the next query`);
				page.find(query);
				assert.strictEqual(page.posts.length, expectedPosts, `${query} has a definitive cached answer`);
				page.lifecycle.invalidate();
				page.find(query);
				expectedPosts += 1;
				assert.strictEqual(page.posts.length, expectedPosts, `${query} re-asks after a change`);
				page.lifecycle.applyResult(page.posts[page.posts.length - 1].requestId, {
					matches: [],
					total: 0,
					limited: false
				});
				assert.strictEqual(page.lifecycle.pendingCount(), 0);
			}
			clock.advance(FIND_TIMEOUT_MS * 2);
			assert.deepStrictEqual(page.hints, [], 'no cancelled timer fires later');
			assert.strictEqual(page.errors.length, expectedErrors);
		} finally {
			clock.restore();
		}
	});

	test('REC-40 a stale answer is dropped and the revealed query asks again at the current revision', () => {
		const clock = fakeTimers();
		try {
			const page = pageCode();
			page.setRevision(5);
			page.find('theta');
			const stale = page.posts[0];
			page.lifecycle.applyResult(stale.requestId, {
				matches: [match('row-stale')],
				total: 1,
				limited: false,
				revision: 4
			});
			assert.deepStrictEqual(page.refreshes, [{ query: 'theta', options: OPTIONS }]);
			assert.strictEqual(page.posts.length, 1, 'the lifecycle only refreshes the revealed query');
			assert.deepStrictEqual(page.find('theta'), []);
			assert.strictEqual(page.posts.length, 2, 'the dropped query is asked again');
			const fresh = page.posts[1];
			page.lifecycle.applyResult(fresh.requestId, {
				matches: [match('row-fresh')],
				total: 1,
				limited: false,
				revision: 5
			});
			assert.deepStrictEqual(page.find('theta'), [match('row-fresh')]);
			assert.strictEqual(page.posts.length, 2, 'the fresh answer is cached');
			page.setRevision(6);
			assert.deepStrictEqual(page.find('theta'), [], 'a cache entry older than the page revision is dropped');
			assert.strictEqual(page.posts.length, 3, 'the stale cache entry asks again');
		} finally {
			clock.restore();
		}
	});

	test('REC-41 a partial answer is replaced when the row stream completes', () => {
		const clock = fakeTimers();
		try {
			const page = pageCode();
			page.setRevision(3);
			page.find('iota');
			page.lifecycle.applyResult(page.posts[0].requestId, {
				matches: [match('row-partial')],
				total: 1,
				limited: false,
				revision: 3,
				partial: true
			});
			assert.deepStrictEqual(page.find('iota'), [match('row-partial')]);
			// The page's row stream completion invalidates the cache and refreshes the widget.
			page.lifecycle.invalidate();
			assert.deepStrictEqual(page.find('iota'), []);
			assert.strictEqual(page.posts.length, 2, 'stream completion asks once more');
			page.lifecycle.applyResult(page.posts[1].requestId, {
				matches: [match('row-final')],
				total: 1,
				limited: false,
				revision: 3
			});
			assert.deepStrictEqual(page.find('iota'), [match('row-final')]);
		} finally {
			clock.restore();
		}
	});

	test('REC-42 source contract: the editor page delegates find requests to the lifecycle', () => {
		const source = readFileSync(join(__dirname, '../../../src/webview/editorMonaco.ts'), 'utf8');
		assert.ok(/new FindRequestLifecycle<MonacoFindMatch>/.test(source), 'the page owns one lifecycle');
		assert.ok(/currentRevision: \(\) => hostRevision/.test(source), 'the lifecycle sees the current revision');
		assert.ok(/nativeFind\.request\(query, options\)/.test(source), 'the bridge requests through it');
		assert.ok(/nativeFind\.applyResult\(requestId, result, error\)/.test(source), 'results settle through it');
		assert.ok(/nativeFind\.invalidate\(\)/.test(source), 'invalidation clears through it');
		assert.ok(
			/result\.partial === true && pendingRows === undefined/.test(source),
			'a late partial answer re-asks once the row stream has finished'
		);
		assert.ok(!/nativeFindRequested|nativeFindCache/.test(source), 'no request or cache map bypasses it');
	});
});
