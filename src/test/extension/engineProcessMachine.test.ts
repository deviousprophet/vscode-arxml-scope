/**
 * The engine's process states already existed as a union; the transitions between
 * them were applied by eight `setState` calls with nothing checking legality, so
 * `disposed` could be revived and `failed` could jump to `running`.
 */
import * as assert from 'assert';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dispatch } from '../../core/stateMachine';
import { EngineClient } from '../../host/engine/engineClient';
import { engineProcessMachine, type EngineProcessState } from '../../host/engine/engineHealth';

const ALL: readonly EngineProcessState[] = ['starting', 'running', 'restarting', 'failed', 'disposed'];

const STREAMING_FAKE_ENGINE = `
function write(header, bodyText) {
  const headerBytes = Buffer.from(JSON.stringify(header), 'utf8');
  const body = Buffer.from(bodyText || '', 'utf8');
  const prefix = Buffer.alloc(6);
  prefix.writeUInt32LE(2 + headerBytes.length + body.length, 0);
  prefix.writeUInt16LE(headerBytes.length, 4);
  process.stdout.write(Buffer.concat([prefix, headerBytes, body]));
}
let buffer = Buffer.alloc(0);
process.stdin.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    if (buffer.length < 6) return;
    const length = buffer.readUInt32LE(0);
    if (buffer.length < 4 + length) return;
    const headerLength = buffer.readUInt16LE(4);
    const header = JSON.parse(buffer.subarray(6, 6 + headerLength).toString('utf8'));
    buffer = buffer.subarray(4 + length);
    if (header.op === 'hello') write({ id: header.id, ok: true, protocol: 1, engine: 'fake' });
    else if (header.op === 'doc.rows') {
      write({ id: header.id, ok: true, chunk: { seq: 0, last: false, total: 2 } }, JSON.stringify([{ id: 'a' }]));
      setTimeout(() => {
        write({ id: header.id, ok: true, chunk: { seq: 1, last: true, total: 2 } }, JSON.stringify([{ id: 'b' }]));
      }, 120);
    }
  }
});
`;

suite('engine process machine', () => {
	test('every declared state has a transition row', () => {
		assert.deepStrictEqual([...engineProcessMachine.states].sort(), [...Object.keys(engineProcessMachine.transitions)].sort());
		assert.deepStrictEqual([...ALL].sort(), [...engineProcessMachine.states].sort(), 'the union and the table agree');
	});

	test('the paths the supervisor actually walks are legal', () => {
		const paths: Array<[EngineProcessState, EngineProcessState]> = [
			['starting', 'restarting'],
			['restarting', 'starting'],
			['starting', 'running'],
			['running', 'restarting'],
			['restarting', 'failed'],
			['running', 'failed'],
			['failed', 'restarting'],
			['starting', 'disposed'],
			['running', 'disposed'],
			['failed', 'disposed'],
			['restarting', 'disposed']
		];
		for (const [from, to] of paths) {
			const result = dispatch(engineProcessMachine, from, to);
			assert.strictEqual(result.ok, true, from + ' -> ' + to + ' must be legal');
		}
	});

	test('disposed is terminal', () => {
		assert.strictEqual(dispatch(engineProcessMachine, 'disposed', 'disposed').ok, true, 'a repeated close stays disposed');
		for (const to of ALL.filter((state) => state !== 'disposed')) {
			const result = dispatch(engineProcessMachine, 'disposed', to);
			assert.strictEqual(result.ok, false, 'disposed -> ' + to + ' must be refused');
			if (!result.ok) {
				assert.strictEqual(result.from, 'disposed');
				assert.strictEqual(result.event, to);
			}
		}
	});

	test('a failed process cannot return to running without a restart', () => {
		const result = dispatch(engineProcessMachine, 'failed', 'running');
		assert.strictEqual(result.ok, false, 'failed -> running skips the restart path');
	});

	test('repeating the same state is legal, so an error update still notifies', () => {
		for (const state of ALL) {
			assert.strictEqual(dispatch(engineProcessMachine, state, state).ok, true, state + ' -> ' + state);
		}
	});

	test('REC-13 requestStream delivers each chunk to the callback before the reply finishes', async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arxml-stream-engine-'));
		const script = path.join(dir, 'stream-engine.cjs');
		fs.writeFileSync(script, STREAMING_FAKE_ENGINE);
		const child = spawn(process.execPath, [script], {
			stdio: ['pipe', 'pipe', 'pipe'],
			env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
		});
		let client: EngineClient | undefined;
		try {
			client = await EngineClient.start({ binary: process.execPath, spawnProcess: () => child });
			let resolved = false;
			const events: Array<{ seq: number | undefined; resolved: boolean; at: number }> = [];
			const chunks = await client.requestStream('doc.rows', {}, undefined, 5000, (chunk) => {
				events.push({ seq: chunk.header.chunk?.seq, resolved, at: Date.now() });
			});
			resolved = true;
			assert.deepStrictEqual(
				events.map((event) => event.seq),
				[0, 1]
			);
			assert.strictEqual(events[0].resolved, false, 'the first frame reaches the callback before resolve');
			assert.ok(events[1].at - events[0].at >= 60, 'the chunks arrived lazily, not together at the end');
			assert.strictEqual(JSON.parse(chunks[0].body.toString('utf8'))[0].id, 'a');
			assert.strictEqual(chunks[1].header.chunk?.total, 2);
		} finally {
			client?.dispose();
			child.kill();
			fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
		}
	});

	test('REC-14 a throwing chunk callback rejects its request and lets the queue continue', async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arxml-stream-engine-'));
		const script = path.join(dir, 'stream-engine.cjs');
		fs.writeFileSync(script, STREAMING_FAKE_ENGINE);
		const child = spawn(process.execPath, [script], {
			stdio: ['pipe', 'pipe', 'pipe'],
			env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
		});
		let client: EngineClient | undefined;
		try {
			client = await EngineClient.start({ binary: process.execPath, spawnProcess: () => child });
			await assert.rejects(
				client.requestStream('doc.rows', {}, undefined, 5000, (chunk) => {
					if (chunk.header.chunk?.last === false) {
						throw new Error('chunk parse failed');
					}
				}),
				/chunk parse failed/
			);
			const next = await client.requestStream('doc.rows', {}, undefined, 5000);
			assert.strictEqual(next.length, 2, 'the next request still completes');
		} finally {
			client?.dispose();
			child.kill();
			fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
		}
	});
});
