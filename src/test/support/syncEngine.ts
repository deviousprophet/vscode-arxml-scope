/**
 * Synchronous engine calls for the pure core suites.
 *
 * The engine owns parsing, so tests that need a `FileIndex` ask it through this
 * helper instead of importing a TypeScript builder. One short-lived engine
 * process per call keeps those suites synchronous; the long-lived suites use
 * `EngineClient`.
 */
import { execFileSync } from 'node:child_process';
import * as path from 'node:path';

import type { FileIndex } from '../../core/index/indexModel';
import { enginePath } from '../../host/engine/engineLoader';

const ROOT = path.resolve(__dirname, '..', '..', '..');

/** Parses one ARXML text into the engine's `FileIndex` shape. */
export function parseFile(uri: string, text: string): FileIndex {
	return request('index.file', { uri }, text) as FileIndex;
}

function answerFor(
	frames: Array<{ header: Record<string, unknown>; body: Buffer }>,
	op: string
): { header: Record<string, unknown>; body: Buffer } {
	const answer = frames.find((frame) => frame.header.id === 1);
	if (answer === undefined) {
		throw new Error(`${op}: engine returned no answer`);
	}
	return answer;
}

function failureText(header: Record<string, unknown>): string {
	return String(header.reason ?? header.fatal ?? 'engine failed');
}

function answerBody(answer: { body: Buffer }): unknown {
	return answer.body.length === 0 ? undefined : (JSON.parse(answer.body.toString('utf8')) as unknown);
}

function request(op: string, header: Record<string, unknown>, body?: string): unknown {
	const headerJson = Buffer.from(JSON.stringify({ id: 1, op, ...header }), 'utf8');
	const bodyBuffer = Buffer.from(body ?? '', 'utf8');
	const prefix = Buffer.alloc(6);
	prefix.writeUInt32LE(2 + headerJson.length + bodyBuffer.length, 0);
	prefix.writeUInt16LE(headerJson.length, 4);
	const input = Buffer.concat([prefix, headerJson, bodyBuffer]);
	const output = execFileSync(enginePath(ROOT), [], {
		input,
		maxBuffer: 512 * 1024 * 1024,
		stdio: ['pipe', 'pipe', 'pipe']
	});
	const answer = answerFor(readFrames(output), op);
	if (answer.header.ok !== true) {
		throw new Error(`${op}: ${failureText(answer.header)}`);
	}
	return answerBody(answer);
}

function readFrames(output: Buffer): Array<{ header: Record<string, unknown>; body: Buffer }> {
	const frames: Array<{ header: Record<string, unknown>; body: Buffer }> = [];
	let offset = 0;
	while (offset + 6 <= output.length) {
		const length = output.readUInt32LE(offset);
		const headerLength = output.readUInt16LE(offset + 4);
		const payload = output.subarray(offset + 6, offset + 4 + length);
		const header = JSON.parse(payload.subarray(0, headerLength).toString('utf8')) as Record<string, unknown>;
		frames.push({ header, body: payload.subarray(headerLength) });
		offset += 4 + length;
	}
	return frames;
}
