/**
 * The engine process client.
 *
 * One long-lived Rust process speaks a framed protocol over stdio:
 * `[u32 LE payload_len][u16 LE header_len][header JSON][body bytes]`. The body carries
 * document text and row JSON raw, so nothing is escaped twice.
 *
 * Pure Node: no `vscode` import. The host passes paths and text; the client owns
 * spawn, framing, correlation and streaming.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

/** The protocol version this client speaks. */
export const EXPECTED_PROTOCOL = 1;

export class EngineError extends Error {
	constructor(
		message: string,
		readonly code?: string
	) {
		super(message);
		this.name = 'EngineError';
	}
}

export interface EngineFrame {
	id?: number;
	ok?: boolean;
	code?: string;
	reason?: string;
	fatal?: string;
	chunk?: { seq: number; last: boolean; total: number };
	[key: string]: unknown;
}

export interface EngineChunk {
	header: EngineFrame;
	body: Buffer<ArrayBufferLike>;
}

/** Joins the bodies of a chunked reply; a single frame is returned unchanged. */
export function joinChunkBodies(chunks: readonly EngineChunk[]): Buffer {
	return chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks.map((chunk) => chunk.body));
}

/** The packaged engine binary for one platform/architecture. */
export function engineBinaryPath(
	root: string,
	platform: string = process.platform,
	arch: string = process.arch
): string {
	const name = platform === 'win32' ? 'arxml-engine.exe' : 'arxml-engine';
	return path.join(root, 'dist', 'engine', `${platform}-${arch}`, name);
}

export interface EngineClientOptions {
	/** The engine executable. */
	binary: string;
	/** Workspace root handed to the engine (used for relative diagnostics). */
	root?: string;
	/** Spawn implementation, for tests. */
	spawnProcess?: (binary: string) => ChildProcessWithoutNullStreams;
	/** Called once when the process exits or is aborted, before pending requests settle. */
	onExit?: (error: EngineError) => void;
}

/** Creates one engine process; the supervisor uses it for every restart. */
export type EngineSpawner = (
	binary: string,
	root: string,
	onExit?: (error: EngineError) => void
) => Promise<EngineClient>;

interface Pending {
	resolve: (chunks: EngineChunk[]) => void;
	reject: (error: Error) => void;
	streamed: EngineChunk[];
	onChunk?: (chunk: EngineChunk) => void;
}

export type WorkPriority = 'interactive' | 'demand' | 'background';
type Lane = WorkPriority;

/** How long a background frame waits after the last interactive request. */
export const IDLE_MS = 750;

interface QueuedRequest {
	id: number;
	op: string;
	frame: Buffer;
	timeoutMs: number;
	lane: Lane;
	/** Background build work drains only after `IDLE_MS` without interactive requests. */
	idleGated: boolean;
	resolve: (chunks: EngineChunk[]) => void;
	reject: (error: Error) => void;
	onChunk?: (chunk: EngineChunk) => void;
}

/**
 * Interactive ops preempt queued demand and background frames; an explicit
 * demand priority puts index work for demanded files ahead of background work.
 * `index.*` without a demand priority stays background.
 */
function laneForOp(op: string, priority?: WorkPriority): Lane {
	if (op === 'hello') {
		return 'interactive';
	}
	for (const prefix of ['doc.', 'text.', 'diff.', 'copy.']) {
		if (op.startsWith(prefix)) {
			return 'interactive';
		}
	}
	return priority === 'interactive' ? 'interactive' : priority === 'demand' ? 'demand' : 'background';
}

const MAX_FRAME = 64 * 1024 * 1024;
const MAX_HEADER = 0xffff;

function assertBuilt(binary: string): void {
	if (!existsSync(binary)) {
		throw new EngineError(`Rust engine is not built at ${binary}; run "npm run engine:build"`);
	}
}

function spawnEngine(options: EngineClientOptions): ChildProcessWithoutNullStreams {
	if (options.spawnProcess) {
		return options.spawnProcess(options.binary);
	}
	const args = options.root ? ['--stdio', '--root', options.root] : ['--stdio'];
	return spawn(options.binary, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
}

function assertProtocol(header: EngineFrame): void {
	if (header.protocol !== EXPECTED_PROTOCOL) {
		throw new EngineError(
			`engine protocol ${String(header.protocol)} does not match ${EXPECTED_PROTOCOL}`
		);
	}
}

/** The request frame, or the reason it cannot be sent. */
function buildFrame(
	id: number,
	op: string,
	header: Record<string, unknown>,
	body: string | Buffer | undefined
): Buffer | string {
	const json = Buffer.from(JSON.stringify({ id, op, ...header }), 'utf8');
	if (json.length > MAX_HEADER) {
		return 'request header is too large';
	}
	const payloadLength = 2 + json.length + bodyLength(body);
	if (payloadLength > MAX_FRAME) {
		return 'request exceeds the frame limit';
	}
	const prefix = Buffer.alloc(6);
	prefix.writeUInt32LE(payloadLength, 0);
	prefix.writeUInt16LE(json.length, 4);
	return Buffer.concat([prefix, json, bodyBuffer(body)]);
}

function bodyLength(body: string | Buffer | undefined): number {
	return body === undefined ? 0 : Buffer.byteLength(body);
}

function bodyBuffer(body: string | Buffer | undefined): Buffer {
	return body === undefined ? Buffer.alloc(0) : Buffer.from(body);
}

function isLastChunk(header: EngineFrame): boolean {
	return header.chunk === undefined || header.chunk.last === true;
}

function isCorrelated(header: EngineFrame): header is EngineFrame & { id: number } {
	return typeof header.id === 'number';
}

/**
 * A started engine process. Requests are correlated by id; a streaming request
 * collects every chunk until the engine marks the last one, so callers can ask for
 * a whole row document without knowing the chunk size.
 */
export class EngineClient {
	private readonly child: ChildProcessWithoutNullStreams;
	private readonly onExit: ((error: EngineError) => void) | undefined;
	private readonly pending = new Map<number, Pending>();
	private readonly queues: Record<Lane, QueuedRequest[]> = { interactive: [], demand: [], background: [] };
	private active: Pending | undefined;
	private nextId = 1;
	private buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
	private closed = false;
	private lastInteractiveAt: number | undefined;
	private idleTimer: ReturnType<typeof setTimeout> | undefined;

	private constructor(child: ChildProcessWithoutNullStreams, onExit?: (error: EngineError) => void) {
		this.child = child;
		this.onExit = onExit;
		child.stdout.on('data', (chunk: Buffer) => this.receive(chunk));
		child.on('exit', (code, signal) => this.handleExit(code, signal));
		child.on('error', (error) => this.handleExit(null, String(error)));
	}

	/** Spawns the engine and completes the handshake. */
	public static async start(options: EngineClientOptions): Promise<EngineClient> {
		assertBuilt(options.binary);
		const client = new EngineClient(spawnEngine(options), options.onExit);
		await client.handshake();
		return client;
	}

	public get isClosed(): boolean {
		return this.closed;
	}

	/** The process id, for health output. */
	public get pid(): number | undefined {
		return this.child.pid;
	}

	/** Requests waiting for a reply, for health output. */
	public get pendingCount(): number {
		return this.pending.size;
	}

	private async handshake(): Promise<void> {
		const hello = await this.request('hello', {}, undefined, 5000);
		assertProtocol(hello.header);
	}

	/** One request; a streaming answer is collected until its last chunk. */
	public async request(
		op: string,
		header: Record<string, unknown> = {},
		body?: string | Buffer,
		timeoutMs = 30_000,
		priority?: WorkPriority
	): Promise<EngineChunk> {
		const chunks = await this.send(op, header, body, timeoutMs, undefined, priority);
		const last = chunks[chunks.length - 1] ?? { header: { ok: false }, body: Buffer.alloc(0) };
		// An index projection may arrive as raw JSON split over several frames;
		// callers parse it once, so join the bodies in order.
		return { header: last.header, body: joinChunkBodies(chunks) };
	}

	/** A request whose answer may arrive in several chunks (rows, diff, diagnostics). */
	public async requestStream(
		op: string,
		header: Record<string, unknown> = {},
		body?: string | Buffer,
		timeoutMs = 30_000,
		onChunk?: (chunk: EngineChunk) => void,
		priority?: WorkPriority
	): Promise<EngineChunk[]> {
		return this.send(op, header, body, timeoutMs, onChunk, priority);
	}

	private send(
		op: string,
		header: Record<string, unknown>,
		body: string | Buffer | undefined,
		timeoutMs: number,
		onChunk?: (chunk: EngineChunk) => void,
		priority?: WorkPriority
	): Promise<EngineChunk[]> {
		if (this.closed) {
			return Promise.reject(new EngineError('engine is not running', 'closed'));
		}
		const id = this.nextId++;
		const frame = buildFrame(id, op, header, body);
		if (typeof frame === 'string') {
			return Promise.reject(new EngineError(frame, 'protocol'));
		}
		const lane = laneForOp(op, priority);
		const idleGated = priority === 'background' && lane === 'background';
		return new Promise<EngineChunk[]>((resolve, reject) => {
			if (lane === 'interactive' && op !== 'hello') {
				this.lastInteractiveAt = Date.now();
			}
			this.queues[lane].push({ id, op, frame, timeoutMs, lane, idleGated, resolve, reject, onChunk });
			this.pump();
		});
	}

	/**
	 * Writes at most one frame in flight. Interactive frames win, then demand,
	 * then background. Gated background build frames wait until no interactive
	 * request arrived for `IDLE_MS`, checked between batches/frames.
	 */
	private pump(): void {
		if (this.closed || this.active !== undefined) {
			return;
		}
		let next = this.queues.interactive.shift() ?? this.queues.demand.shift();
		if (next === undefined) {
			const background = this.queues.background;
			if (background.length === 0) {
				return;
			}
			const wait =
				this.lastInteractiveAt === undefined ? 0 : this.lastInteractiveAt + IDLE_MS - Date.now();
			// Legacy background lookups skip a gated build frame instead of waiting behind it.
			let chosen = -1;
			for (let index = 0; index < background.length; index++) {
				if (background[index].idleGated && wait > 0) {
					continue;
				}
				chosen = index;
				break;
			}
			if (chosen < 0) {
				if (this.idleTimer === undefined) {
					this.idleTimer = setTimeout(() => {
						this.idleTimer = undefined;
						this.pump();
					}, wait);
				}
				return;
			}
			next = background.splice(chosen, 1)[0];
		}
		if (this.idleTimer !== undefined) {
			clearTimeout(this.idleTimer);
			this.idleTimer = undefined;
		}
		if (next === undefined) {
			return;
		}
		// Timeout starts when the frame is actually written, not while queued.
		const timer = setTimeout(() => {
			const entry = this.pending.get(next.id);
			if (entry === undefined) {
				return;
			}
			this.pending.delete(next.id);
			entry.reject(new EngineError(`engine request "${next.op}" timed out`, 'timeout'));
		}, next.timeoutMs);
		const entry: Pending = {
			streamed: [],
			onChunk: next.onChunk,
			resolve: (chunks) => {
				clearTimeout(timer);
				this.active = undefined;
				next.resolve(chunks);
				this.pump();
			},
			reject: (error) => {
				clearTimeout(timer);
				this.active = undefined;
				next.reject(error);
				this.pump();
			}
		};
		this.active = entry;
		this.pending.set(next.id, entry);
		this.child.stdin.write(next.frame);
	}

	private receive(chunk: Buffer): void {
		this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
		this.drain();
	}

	/** Parses every complete frame in the buffer. */
	private drain(): void {
		while (this.buffer.length >= 6) {
			const frame = this.nextFrame();
			if (frame === undefined) {
				return;
			}
			this.deliver(frame.header, frame.body);
		}
	}

	/** The next complete frame, or `undefined` while the buffer is short or bad. */
	private nextFrame(): { header: EngineFrame; body: Buffer } | undefined {
		const payloadLength = this.buffer.readUInt32LE(0);
		if (!isValidPayload(payloadLength)) {
			this.abort(new EngineError('engine sent an invalid frame', 'protocol'));
			return undefined;
		}
		if (this.buffer.length < 4 + payloadLength) {
			return undefined;
		}
		const headerLength = this.buffer.readUInt16LE(4);
		const header = this.parseHeader(this.buffer.subarray(6, 6 + headerLength));
		const body = Buffer.from(this.buffer.subarray(6 + headerLength, 4 + payloadLength));
		this.buffer = this.buffer.subarray(4 + payloadLength);
		return header === undefined ? undefined : { header, body };
	}

	private parseHeader(bytes: Buffer): EngineFrame | undefined {
		try {
			return JSON.parse(bytes.toString('utf8')) as EngineFrame;
		} catch {
			this.abort(new EngineError('engine sent a malformed header', 'protocol'));
			return undefined;
		}
	}

	private deliver(header: EngineFrame, body: Buffer): void {
		if (!isCorrelated(header)) {
			this.deliverNotification(header);
			return;
		}
		const entry = this.pending.get(header.id);
		if (entry !== undefined) {
			this.complete(header.id, entry, header, body);
		}
	}

	private deliverNotification(header: EngineFrame): void {
		if (header.fatal !== undefined) {
			this.abort(new EngineError(String(header.reason ?? 'engine fatal error'), 'fatal'));
		}
	}

	private complete(id: number, entry: Pending, header: EngineFrame, body: Buffer): void {
		if (header.ok === false) {
			this.pending.delete(id);
			entry.reject(new EngineError(String(header.reason ?? 'engine request failed'), header.code));
			return;
		}
		const chunk: EngineChunk = { header, body };
		entry.streamed.push(chunk);
		try {
			entry.onChunk?.(chunk);
		} catch (error) {
			this.pending.delete(id);
			entry.reject(error instanceof Error ? error : new EngineError(String(error), 'protocol'));
			return;
		}
		if (isLastChunk(header)) {
			this.pending.delete(id);
			entry.resolve(entry.streamed);
		}
	}

	private handleExit(code: number | null, signal: string | null): void {
		if (this.closed) {
			return;
		}
		this.closed = true;
		const error = exitError(code, signal);
		this.fail(error);
		this.onExit?.(error);
	}

	/** Ends this process after a protocol violation and rejects everything pending. */
	private abort(error: EngineError): void {
		if (this.closed) {
			return;
		}
		this.closed = true;
		this.fail(error);
		this.onExit?.(error);
		this.child.kill();
	}

	private fail(error: Error): void {
		if (this.idleTimer !== undefined) {
			clearTimeout(this.idleTimer);
			this.idleTimer = undefined;
		}
		for (const entry of this.pending.values()) {
			entry.reject(error);
		}
		this.pending.clear();
		this.active = undefined;
		for (const lane of ['interactive', 'demand', 'background'] as const) {
			for (const queued of this.queues[lane].splice(0)) {
				queued.reject(error);
			}
		}
	}

	public dispose(): void {
		this.closed = true;
		this.fail(new EngineError('engine disposed', 'disposed'));
		this.child.kill();
	}
}

function isValidPayload(payloadLength: number): boolean {
	return payloadLength >= 2 && payloadLength <= MAX_FRAME;
}

function exitError(code: number | null, signal: string | null): EngineError {
	const suffix = signal === null ? '' : `, ${signal}`;
	return new EngineError(
		`engine exited (${code ?? 'null'}${suffix}); run "ARXML Scope: Show Engine Status" for details`,
		'exited'
	);
}
