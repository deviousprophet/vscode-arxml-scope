/**
 * Supervisor tests: restart, replay, stable ids, give-up and disposal.
 *
 * The fake client speaks just enough of the protocol for `createEngine` to work, so
 * the test exercises the real supervisor and the real core-engine adapter without a
 * Rust binary. Restart timers are unref'd; dispose clears them.
 */
import * as assert from 'assert';

import { EngineError, type EngineChunk, type EngineClient, type EngineSpawner } from '../../host/engine/engineClient';
import { createEngineSupervisor, EngineSupervisor } from '../../host/engine/engineSupervisor';
import { formatEngineHealth } from '../../host/engine/engineHealth';

const ROW_OPTIONS = { sort: 'all' as const, sortExcept: [] };

function emptyFileIndex(uri: string): Record<string, unknown> {
	return { uri, lineStarts: [], elements: [], references: [], definitions: [], packages: [] };
}

class FakeClient {
	public closed = false;
	public readonly pid: number;
	public readonly opened = new Map<number, { uri: string; text: string }>();
	public closeCount = 0;
	/** Throw a process-exit failure while replaying `doc.open` for this URI. */
	public failOpenUri: string | undefined;
	private nextDocument = 1;
	/** Crash the process instead of answering the update for this engine doc id. */
	public crashOnUpdate: number | undefined;
	/** Last priority lane passed to each workspace load op. */
	public readonly lanes = new Map<string, string | undefined>();
	private readonly onExit: ((error: EngineError) => void) | undefined;

	public constructor(onExit?: (error: EngineError) => void, pid = 100) {
		this.onExit = onExit;
		this.pid = pid;
	}

	public get isClosed(): boolean {
		return this.closed;
	}

	public get pendingCount(): number {
		return 0;
	}

	private readonly handlers: Record<string, (header: Record<string, unknown>, body?: string | Buffer) => EngineChunk> = {
		hello: () => this.chunk({ protocol: 1, engine: 'fake-1' }),
		status: () => this.chunk({ memoryBytes: 12 * 1024 * 1024 }),
		'doc.open': (header, body) => {
			if (this.failOpenUri !== undefined && this.failOpenUri === String(header.uri)) {
				this.failOpenUri = undefined;
				this.closed = true;
				throw new EngineError('engine exited (1, replay)', 'exited');
			}
			const docId = this.nextDocument++;
			this.opened.set(docId, { uri: String(header.uri), text: String(body ?? '') });
			return this.chunk({ docId });
		},
		'doc.close': (header) => {
			this.closeCount += 1;
			this.opened.delete(Number(header.docId));
			return this.chunk({});
		},
		'doc.plan': () =>
			this.chunk(
				{},
				Buffer.from(
					JSON.stringify({
						ok: true,
						record: {
							nodeId: 'n',
							region: 'r',
							range: { start: 0, end: 0 },
							oldText: '',
							newText: 'x'
						}
					})
				)
			),
		'doc.update': (header) => {
			if (this.crashOnUpdate !== undefined && Number(header.docId) === this.crashOnUpdate) {
				this.crashOnUpdate = undefined;
				this.crash();
				throw new EngineError('engine exited (1, crash)', 'exited');
			}
			return this.chunk({}, Buffer.from(JSON.stringify({ at: 0, remove: 0, rows: [], structural: false })));
		},
		'doc.rows': () =>
			this.chunk(
				{ chunk: { seq: 0, last: true, total: 2 } },
				Buffer.from(JSON.stringify([{ id: 'a' }, { id: 'b' }]))
			),
		'index.load': (header) =>
			this.chunk({}, Buffer.from(JSON.stringify(emptyFileIndex(String(header.uri))))),
		'index.loadMany': (header, body) =>
			this.chunk(
				{},
				Buffer.from(
					JSON.stringify(
						header.reset === true ? [] : (JSON.parse(String(body ?? '[]')) as Array<{ uri: string }>).map((file) => emptyFileIndex(file.uri))
					)
				)
			)
	};

	public async request(
		op: string,
		header: Record<string, unknown> = {},
		body?: string | Buffer,
		_timeoutMs?: number,
		priority?: string
	): Promise<EngineChunk> {
		this.lanes.set(op, priority);
		const handler = this.handlers[op];
		return handler === undefined ? this.chunk({ ok: true }) : handler(header, body);
	}

	public async requestStream(
		op: string,
		header: Record<string, unknown> = {},
		_body?: string | Buffer,
		_timeoutMs?: number,
		onChunk?: (chunk: EngineChunk) => void
	): Promise<EngineChunk[]> {
		const chunk = await this.request(op, header);
		onChunk?.(chunk);
		return [chunk];
	}

	public crash(): void {
		if (this.closed) {
			return;
		}
		this.closed = true;
		this.onExit?.(new EngineError('engine exited (1, crash)', 'exited'));
	}

	public dispose(): void {
		this.closed = true;
	}

	private chunk(header: Record<string, unknown>, body: Buffer = Buffer.alloc(0)): EngineChunk {
		return { header: { id: 1, ok: true, ...header }, body };
	}
}

function fakeSpawner(pidBase = 100): { clients: FakeClient[]; start: EngineSpawner } {
	const clients: FakeClient[] = [];
	const start: EngineSpawner = async (_binary, _root, onExit) => {
		const client = new FakeClient(onExit, pidBase + clients.length);
		clients.push(client);
		return client as unknown as EngineClient;
	};
	return { clients, start };
}

async function waitForClients(clients: FakeClient[], count: number): Promise<void> {
	for (let attempt = 0; attempt < 100 && clients.length < count; attempt++) {
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	if (clients.length < count) {
		throw new Error(`expected ${count} clients, saw ${clients.length}`);
	}
}

async function waitForRunning(engine: { health?: () => Promise<{ state: string }> }): Promise<void> {
	for (let attempt = 0; attempt < 100; attempt++) {
		if (await isRunning(engine)) {
			return;
		}
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error('the supervisor did not return to running');
}

async function isRunning(engine: { health?: () => Promise<{ state: string }> }): Promise<boolean> {
	const health = await engine.health?.();
	return health?.state === 'running';
}

suite('engine supervisor', () => {
	test('reopens live documents after a process crash and keeps their ids', async () => {
		const { clients, start } = fakeSpawner();
		const engine = await createEngineSupervisor({ binary: 'fake', root: '/', start });
		try {
			const docId = await engine.openDocument('mem://left.arxml', () => '<A/>', ROW_OPTIONS);
			assert.strictEqual(docId, 1);
			assert.strictEqual(clients.length, 1);

			clients[0].crash();
			const planned = await engine.planEdit(docId, { kind: 'value', nodeId: 'n', value: '2' });
			assert.strictEqual(planned.ok, true);
			assert.strictEqual(clients.length, 2, 'a second process replaced the crashed one');
			assert.deepStrictEqual(clients[1].opened.get(1), {
				uri: 'mem://left.arxml',
				text: '<A/>'
			});

			const second = await engine.openDocument('mem://right.arxml', () => '<B/>', ROW_OPTIONS);
			assert.strictEqual(second, 2, 'host ids are stable across processes');
			assert.strictEqual((await engine.health?.())?.openDocuments, 2);
		} finally {
			engine.dispose();
		}
	});

	test('quarantines the document that crashed the engine and keeps the rest usable', async () => {
		const { clients, start } = fakeSpawner();
		const engine = await createEngineSupervisor({ binary: 'fake', root: '/', start });
		try {
			const left = await engine.openDocument('mem://left.arxml', () => '<A/>', ROW_OPTIONS);
			const right = await engine.openDocument('mem://right.arxml', () => '<B/>', ROW_OPTIONS);

			clients[0].crashOnUpdate = left;
			await assert.rejects(
				() => engine.updateDocument(left, [{ start: 1, end: 2, text: 'XY' }]),
				/engine exited/
			);

			await waitForClients(clients, 2);
			await waitForRunning(engine);
			assert.match(engine.quarantineFor?.('mem://left.arxml')?.reason ?? '', /engine exited/);
			assert.strictEqual(engine.quarantineFor?.('mem://right.arxml'), undefined);

			// Lazy replay: only the surviving document is opened in the new process.
			const planned = await engine.planEdit(right, { kind: 'value', nodeId: 'n', value: '2' });
			assert.strictEqual(planned.ok, true);
			assert.deepStrictEqual([...clients[1].opened.values()], [{ uri: 'mem://right.arxml', text: '<B/>' }]);
			await assert.rejects(
				() => engine.planEdit(left, { kind: 'value', nodeId: 'n', value: '2' }),
				/unknown document/
			);
		} finally {
			engine.dispose();
		}
	});

	test('replays the text the host has now, not a copy the supervisor kept', async () => {
		const { clients, start } = fakeSpawner();
		const engine = await createEngineSupervisor({ binary: 'fake', root: '/', start });
		try {
			let text = 'abcd';
			let reads = 0;
			const docId = await engine.openDocument(
				'mem://left.arxml',
				() => {
					reads++;
					return text;
				},
				ROW_OPTIONS
			);
			assert.strictEqual(reads, 1, 'the text is read once for the open');
			await engine.updateDocument(docId, [{ start: 1, end: 2, text: 'XY' }]);
			// The host text moves on, including changes the engine never saw.
			text = 'aXYcd and more';
			clients[0].crash();
			await engine.planEdit(docId, { kind: 'value', nodeId: 'n', value: '2' });
			assert.strictEqual(reads, 2, 'the replay asks the host instead of a stored copy');
			assert.strictEqual(clients[1].opened.get(1)?.text, 'aXYcd and more');
		} finally {
			engine.dispose();
		}
	});

	test('gives up after the restart limit with an actionable error', async () => {
		const start: EngineSpawner = async () => {
			throw new EngineError('spawn failed', 'spawn');
		};
		const supervisor = new EngineSupervisor({ binary: 'fake', root: '/', start, maxRestarts: 2 });
		await assert.rejects(() => supervisor.start(), /spawn failed/);
		await assert.rejects(
			() => supervisor.openDocument('mem://x.arxml', () => '', ROW_OPTIONS),
			(error: Error) => {
				assert.match(error.message, /unavailable/);
				assert.match(error.message, /Restart Engine/);
				assert.doesNotMatch(error.message, /reload the window/i);
				return true;
			}
		);
		const health = await supervisor.health();
		assert.strictEqual(health.state, 'failed');
		assert.match(health.lastError ?? '', /spawn failed/);
		supervisor.dispose();
	});

	test('counts rapid process crashes and gives up at the limit', async () => {
		const { clients, start } = fakeSpawner();
		const engine = await createEngineSupervisor({ binary: 'fake', root: '/', start, maxRestarts: 3 });
		try {
			const docId = await engine.openDocument('mem://left.arxml', () => '<A/>', ROW_OPTIONS);
			clients[0].crash();
			await waitForClients(clients, 2);
			await waitForRunning(engine);
			clients[1].crash();
			await waitForClients(clients, 3);
			await waitForRunning(engine);
			clients[2].crash();
			await new Promise((resolve) => setTimeout(resolve, 100));
			const health = await engine.health!();
			assert.strictEqual(health.state, 'failed');
			assert.match(health.lastError ?? '', /exited/);
			await assert.rejects(
				() => engine.planEdit(docId, { kind: 'value', nodeId: 'n', value: '2' }),
				/unavailable/
			);
		} finally {
			engine.dispose();
		}
	});

	test('a successful request clears the last error', async () => {
		const { clients, start } = fakeSpawner();
		const engine = await createEngineSupervisor({ binary: 'fake', root: '/', start });
		try {
			const docId = await engine.openDocument('mem://left.arxml', () => '<A/>', ROW_OPTIONS);
			clients[0].crash();
			await waitForClients(clients, 2);
			await waitForRunning(engine);
			assert.match((await engine.health!()).lastError ?? '', /exited/);
			await engine.planEdit(docId, { kind: 'value', nodeId: 'n', value: '2' });
			const health = await engine.health!();
			assert.strictEqual(health.lastError, undefined);
			assert.strictEqual(health.state, 'running');
		} finally {
			engine.dispose();
		}
	});

	test('REC-15 closing a document deletes its host id before the close frame and ignores unknown ids', async () => {
		const { clients, start } = fakeSpawner();
		const supervisor = new EngineSupervisor({ binary: 'fake', root: '/', start });
		try {
			await supervisor.start();
			const docId = await supervisor.openDocument('mem://left.arxml', () => '<A/>', ROW_OPTIONS);
			const documents = (supervisor as unknown as { documents: Map<number, unknown> }).documents;
			assert.strictEqual(documents.size, 1);
			await supervisor.closeDocument(docId);
			assert.strictEqual(documents.size, 0, 'the host id is gone before the close frame');
			assert.strictEqual(clients[0].closeCount, 1, 'one doc.close frame is sent');
			await supervisor.closeDocument(docId);
			await supervisor.closeDocument(9999);
			assert.strictEqual(clients[0].closeCount, 1, 'an unknown id sends no close frame');
		} finally {
			supervisor.dispose();
		}
	});

	test('REC-16 a process failure while replaying an open quarantines the replayed document', async () => {
		const { clients, start } = fakeSpawner();
		const engine = await createEngineSupervisor({ binary: 'fake', root: '/', start });
		try {
			const left = await engine.openDocument('mem://left.arxml', () => '<A/>', ROW_OPTIONS);
			const right = await engine.openDocument('mem://right.arxml', () => '<B/>', ROW_OPTIONS);
			clients[0].crash();
			await waitForClients(clients, 2);
			await waitForRunning(engine);
			assert.strictEqual(
				engine.quarantineFor?.('mem://left.arxml'),
				undefined,
				'an idle process exit quarantines nothing'
			);

			clients[1].failOpenUri = 'mem://left.arxml';
			await assert.rejects(
				() => engine.planEdit(left, { kind: 'value', nodeId: 'n', value: '2' }),
				/engine exited/
			);
			assert.match(
				engine.quarantineFor?.('mem://left.arxml')?.reason ?? '',
				/engine exited/,
				'a replay crash attributes the replayed document'
			);
			assert.strictEqual(engine.quarantineFor?.('mem://right.arxml'), undefined);

			await waitForClients(clients, 3);
			await waitForRunning(engine);
			const planned = await engine.planEdit(right, { kind: 'value', nodeId: 'n', value: '2' });
			assert.strictEqual(planned.ok, true, 'other documents replay on the replacement process');
			await assert.rejects(
				() => engine.planEdit(left, { kind: 'value', nodeId: 'n', value: '2' }),
				/unknown document/
			);
		} finally {
			engine.dispose();
		}
	});

	test('a failed open does not leak its uri into a later idle exit', async () => {
		const { clients, start } = fakeSpawner();
		const engine = await createEngineSupervisor({ binary: 'fake', root: '/', start });
		try {
			clients[0].failOpenUri = 'mem://right.arxml';
			await assert.rejects(
				() => engine.openDocument('mem://right.arxml', () => '<B/>', ROW_OPTIONS),
				/engine exited/
			);
			await waitForClients(clients, 2);
			await waitForRunning(engine);
			engine.clearQuarantine?.('mem://right.arxml');

			clients[1].crash();
			await waitForClients(clients, 3);
			await waitForRunning(engine);
			assert.strictEqual(
				engine.quarantineFor?.('mem://right.arxml'),
				undefined,
				'an idle exit must not reuse a failure from the previous process'
			);
		} finally {
			engine.dispose();
		}
	});

	test('workspace loads forward their priority lane', async () => {
		const { clients, start } = fakeSpawner();
		const engine = await createEngineSupervisor({ binary: 'fake', root: '/', start });
		try {
			await engine.loadWorkspace('mem://a.arxml', '<A/>', 'demand');
			await engine.loadWorkspaceMany([{ uri: 'mem://b.arxml', text: '<B/>' }], false, 'background');
			assert.strictEqual(clients[0].lanes.get('index.load'), 'demand');
			assert.strictEqual(clients[0].lanes.get('index.loadMany'), 'background');
		} finally {
			engine.dispose();
		}
	});

	test('dispose stops restarts', async () => {
		const { clients, start } = fakeSpawner();
		const engine = await createEngineSupervisor({ binary: 'fake', root: '/', start });
		await engine.openDocument('mem://left.arxml', () => '<A/>', ROW_OPTIONS);
		engine.dispose();
		await new Promise((resolve) => setTimeout(resolve, 200));
		assert.strictEqual(clients.length, 1, 'no process was spawned after dispose');
	});

	test('REC-17 documentRows forwards each chunk and returns the flattened rows', async () => {
		const { start } = fakeSpawner();
		const engine = await createEngineSupervisor({ binary: 'fake', root: '/', start });
		try {
			const docId = await engine.openDocument('mem://rows.arxml', () => '<A/>', ROW_OPTIONS);
			const chunks: Array<{ count: number; total: number | undefined; last: boolean }> = [];
			const rows = await engine.documentRows(docId, ROW_OPTIONS, (chunk) => {
				chunks.push({ count: chunk.rows.length, total: chunk.total, last: chunk.last });
			});
			assert.deepStrictEqual(chunks, [{ count: 2, total: 2, last: true }]);
			assert.deepStrictEqual(
				rows.map((row) => row.id),
				['a', 'b']
			);
		} finally {
			engine.dispose();
		}
	});

	test('formats every health field', async () => {
		const { start } = fakeSpawner(4242);
		const engine = await createEngineSupervisor({ binary: 'fake', root: '/', start });
		try {
			const health = await engine.health?.();
			assert.ok(health);
			const text = formatEngineHealth(health);
			assert.match(text, /state:\s+running/);
			assert.match(text, /engine version:\s+fake-1/);
			assert.match(text, /pid:\s+4242/);
			assert.match(text, /open documents:\s+0/);
			assert.match(text, /memory:\s+12 MiB/);
			assert.match(text, /last error:\s+none/);
		} finally {
			engine.dispose();
		}
	});
});
