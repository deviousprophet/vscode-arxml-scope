/**
 * Text-feature request timings on the shared 26 MiB fixture.
 *
 * Test-only. Each stage is measured at the client boundary; the host-side parse
 * of the largest answer is measured separately so the 50 ms host-thread target
 * stays visible in the record.
 */
import { performance } from 'node:perf_hooks';

import { EngineClient } from '../../host/engine/engineClient';
import { enginePath } from '../../host/engine/engineLoader';
import { buildEcucArxml } from './ecucLargeFixture';
import { benchmarkReporter, type BenchmarkRecord } from './benchmarkUtils';

const record = benchmarkReporter('text-benchmark');

interface Timed<T> {
	value: T;
	elapsedMs: number;
}

async function timed<T>(run: () => Promise<T>): Promise<Timed<T>> {
	const started = performance.now();
	const value = await run();
	return { value, elapsedMs: performance.now() - started };
}

async function body<T>(
	client: EngineClient,
	op: string,
	header: Record<string, unknown>,
	text?: string
): Promise<T> {
	const frame = text === undefined
		? await client.request(op, header)
		: await client.request(op, header, text);
	return JSON.parse(frame.body.toString('utf8')) as T;
}

function statusOf(ecuc: boolean): BenchmarkRecord['status'] {
	return ecuc ? 'ok' : 'failed';
}

function countOf(value: unknown): number {
	return Array.isArray(value) ? value.length : 0;
}

function seen(value: unknown): boolean {
	return value !== null;
}

async function measure(client: EngineClient, text: string, offset: number): Promise<BenchmarkRecord> {
	const uri = 'mem://text-benchmark.arxml';
	const opened = await timed(() =>
		body<{ version: number; ecuc: boolean }>(client, 'text.open', { uri, version: 1 }, text)
	);
	const symbolsFrame = await timed(() => client.request('text.symbols', { uri, version: 1 }));
	const symbolsParse = await timed(async () =>
		JSON.parse(symbolsFrame.value.body.toString('utf8')) as unknown[] | null
	);
	const token = await timed(() => body(client, 'text.token', { uri, version: 1, offset }));
	const links = await timed(() => body<unknown[]>(client, 'text.links', { uri, version: 1 }));
	const hover = await timed(() => body(client, 'text.hover', { uri, version: 1, offset }));
	return {
		sourceMiB: Math.round(Buffer.byteLength(text, 'utf8') / 1048576),
		status: statusOf(opened.value.ecuc),
		bytes: Buffer.byteLength(text, 'utf8'),
		symbols: countOf(symbolsParse.value),
		token: seen(token.value),
		links: countOf(links.value),
		hover: seen(hover.value),
		openMs: Math.round(opened.elapsedMs),
		symbolsMs: Math.round(symbolsFrame.elapsedMs + symbolsParse.elapsedMs),
		symbolsEngineMs: Math.round(symbolsFrame.elapsedMs),
		symbolsParseMs: Math.round(symbolsParse.elapsedMs),
		tokenMs: Math.round(token.elapsedMs),
		linksMs: Math.round(links.elapsedMs),
		hoverMs: Math.round(hover.elapsedMs),
	};
}

async function main(): Promise<void> {
	const text = buildEcucArxml('left');
	const offset = text.indexOf('>', text.indexOf('DEFINITION-REF')) + 1;
	const client = await EngineClient.start({ binary: enginePath(process.cwd()), root: process.cwd() });
	try {
		const result = await measure(client, text, offset);
		record(result);
		if (result.status !== 'ok') {
			process.exitCode = 1;
		}
	} finally {
		client.dispose();
	}
}

void main();
