#!/usr/bin/env node
/**
 * Repro for the invalid-frame crash on large workspaces.
 *
 * Loads several copies of one large ARXML file into the engine workspace and
 * requests `index.snapshot`. The host refuses frames above 64 MiB, so any frame
 * larger than that is the crash. Exits 1 on the first oversized frame.
 *
 * Usage: node repro-snapshot-frame.mjs [file] [copies]
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const HOST_MAX_FRAME = 64 * 1024 * 1024;
const ENGINE_BUDGET = 32 * 1024 * 1024;
const HEADER_RESERVE = 4096;
const platform = `${process.platform}-${process.arch}`;
const engine = join(ROOT, 'dist', 'engine', platform, process.platform === 'win32' ? 'arxml-engine.exe' : 'arxml-engine');
const input = process.argv[2] ?? 'H:/workspace/sample/arxml/all-cases.arxml';
const copies = Number(process.argv[3] ?? '3');

if (!existsSync(engine)) {
	console.error(`engine not built: ${engine} (run npm run engine:build)`);
	process.exit(2);
}
if (!existsSync(input)) {
	console.error(`input not found: ${input}`);
	process.exit(2);
}

const text = readFileSync(input, 'utf8');
const bytes = Buffer.byteLength(text);
const child = spawn(engine, ['--stdio'], { stdio: ['pipe', 'pipe', 'inherit'] });
let buffer = Buffer.alloc(0);
let frames = 0;
let oversized = false;
let maxFrame = 0;
let pendingLoads = new Set();
let snapshotSeen = false;
let indexSeen = false;

function send(header, body) {
	const head = Buffer.from(JSON.stringify(header));
	const payload = body ? Buffer.from(body) : Buffer.alloc(0);
	const length = 2 + head.length + payload.length;
	const prefix = Buffer.alloc(6);
	prefix.writeUInt32LE(length, 0);
	prefix.writeUInt16LE(head.length, 4);
	child.stdin.write(Buffer.concat([prefix, head, payload]));
}

for (let index = 1; index <= copies; index++) {
	const id = index;
	pendingLoads.add(id);
	send({ id, op: 'index.load', uri: `file:///repro/copy-${index}.arxml` }, text);
}
send({ id: 100, op: 'doc.open', uri: 'file:///repro/open.arxml', options: { sort: 'all' } }, text);

child.stdout.on('data', (chunk) => {
	buffer = Buffer.concat([buffer, chunk]);
	while (buffer.length >= 6) {
		const length = buffer.readUInt32LE(0);
		if (length > maxFrame) {
			maxFrame = length;
		}
		if (length < 2 || length > HOST_MAX_FRAME) {
			oversized = true;
			console.error(`FAIL frame ${frames + 1}: ${length} bytes exceeds the host cap ${HOST_MAX_FRAME}`);
			finish(1);
			return;
		}
		if (length > ENGINE_BUDGET + HEADER_RESERVE) {
			console.error(`WARN frame ${frames + 1}: ${length} bytes exceeds the engine budget ${ENGINE_BUDGET}`);
		}
		if (buffer.length < 4 + length) {
			return;
		}
		const headerLength = buffer.readUInt16LE(4);
		const header = JSON.parse(buffer.subarray(6, 6 + headerLength).toString('utf8'));
		buffer = buffer.subarray(4 + length);
		frames++;
		if (pendingLoads.delete(header.id) && pendingLoads.size === 0) {
			send({ id: 1000, op: 'index.snapshot' });
		}
		if (header.id === 100) {
			send({ id: 101, op: 'doc.index', docId: header.docId, file: 'file:///repro/open.arxml' });
		}
		if (header.id === 101) {
			indexSeen = true;
		}
		if (header.id === 1000 && (header.chunk?.last || header.chunk === undefined)) {
			snapshotSeen = true;
		}
		if (snapshotSeen && indexSeen) {
			finish(oversized ? 1 : 0);
		}
	}
});

function finish(code) {
	console.log(`frames=${frames} copies=${copies} inputBytes=${bytes} maxFrame=${maxFrame} result=${code === 0 ? 'PASS' : 'FAIL'}`);
	if (!child.killed) {
		child.kill();
	}
	process.exitCode = code;
}
