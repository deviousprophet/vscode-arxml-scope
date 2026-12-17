/**
 * Incremental-parse benchmark on the ~100 MiB synthetic ECUC-Values fixture:
 * full open (upload + parse + rows), one value edit, one localized structural
 * edit (parameter insert), and a refused out-of-node full reparse.
 *
 * Test-only. Nothing here runs at import time in the extension.
 */
import { existsSync } from 'node:fs';
import { performance } from 'node:perf_hooks';

import { SORT_EXCEPTIONS } from '../../core/ecuc/order';
import { engineBinaryPath, EngineClient } from '../../host/engine/engineClient';
import { benchmarkReporter, retainedBytes } from './benchmarkUtils';
import { buildEcucArxml } from './ecucLargeFixture';

const MODULE_COUNT = 46;
const ROW_OPTIONS = { sort: 'all' as const, sortExcept: [...SORT_EXCEPTIONS] };

const report = benchmarkReporter('incremental-parse');

interface RowPatch {
	at: number;
	remove: number;
	rows: unknown[];
	structural: boolean;
	reparse?: 'full' | 'local';
	reparseReason?: string;
}

async function main(): Promise<void> {
	const chunkText = buildEcucArxml('left', { moduleCount: MODULE_COUNT });
	const bytes = Buffer.from(chunkText, 'utf8');
	const sourceMiB = Math.round(bytes.length / 1048576);
	const binary = engineBinaryPath(process.cwd());
	if (!existsSync(binary)) {
		report({
			sourceMiB,
			status: 'skipped',
			reason: `engine not built at ${binary}; run npm run engine:build`
		});
		return;
	}
	const client = await EngineClient.start({ binary });
	try {
		const openStarted = performance.now();
		const begun = await client.request('doc.open.begin', {
			uri: '/synthetic/left.arxml',
			options: ROW_OPTIONS
		});
		const uploadId = begun.header.uploadId;
		if (typeof uploadId !== 'number') {
			throw new Error('engine did not return an upload id');
		}
		for (let seq = 0, at = 0; at < bytes.length; seq += 1, at += 1024 * 1024) {
			await client.request(
				'doc.open.chunk',
				{ uploadId, seq },
				bytes.subarray(at, Math.min(at + 1024 * 1024, bytes.length))
			);
		}
		const opened = await client.request('doc.open.end', { uploadId }, undefined, 120_000);
		const openMs = Math.round(performance.now() - openStarted);
		const docId = Number(opened.header.docId);
		const rowsStarted = performance.now();
		const chunks = await client.requestStream('doc.rows', { docId, options: ROW_OPTIONS });
		const rowsMs = Math.round(performance.now() - rowsStarted);
		const fullOpenMs = openMs + rowsMs;
		const rows = chunks.flatMap((chunk) =>
			chunk.body.length === 0
				? []
				: (JSON.parse(chunk.body.toString('utf8')) as Array<{
						id: string;
						kind: string;
						valueKind?: string;
					}>)
		);
		const target = rows.find((row) => row.valueKind === 'numeric');
		if (!target) {
			throw new Error('the fixture has no numeric parameter');
		}

		const valueStarted = performance.now();
		for (let index = 0; index < 3; index += 1) {
			const planned = await client.request('doc.plan', {
				docId,
				kind: 'value',
				nodeId: target.id,
				value: String(9100 + index)
			});
			const plan = JSON.parse(planned.body.toString('utf8')) as {
				ok: boolean;
				record?: { range: { start: number; end: number }; newText: string };
			};
			if (!plan.ok || !plan.record) {
				throw new Error('value plan refused');
			}
			await client.request('doc.update', {
				docId,
				edits: [{ start: plan.record.range.start, end: plan.record.range.end, text: plan.record.newText }]
			});
		}
		const valueUpdateMs = Math.round((performance.now() - valueStarted) / 3);

		const at = chunkText.indexOf('</PARAMETER-VALUES>');
		if (at < 0) {
			throw new Error('the fixture has no PARAMETER-VALUES');
		}
		const inserted =
			'<ECUC-NUMERICAL-PARAM-VALUE><DEFINITION-REF DEST="ECUC-INTEGER-PARAM-DEF">/SyntheticPkg/Mod0/Container0/Inserted</DEFINITION-REF><VALUE>3</VALUE></ECUC-NUMERICAL-PARAM-VALUE>';
		let structuralMs = 0;
		let structuralReparse = '';
		for (let index = 0; index < 3; index += 1) {
			const started = performance.now();
			const updated = await client.request('doc.update', {
				docId,
				edits: [{ start: at, end: at, text: inserted }]
			});
			structuralMs += performance.now() - started;
			const patch = JSON.parse(updated.body.toString('utf8')) as RowPatch;
			structuralReparse = `${patch.reparse ?? 'absent'}:${patch.structural}`;
		}
		const structuralUpdateMs = Math.round(structuralMs / 3);

		const refusedStarted = performance.now();
		const refused = await client.request('doc.update', {
			docId,
			edits: [{ start: 0, end: 0, text: ' ' }]
		});
		const refusedUpdateMs = Math.round(performance.now() - refusedStarted);
		const refusedPatch = JSON.parse(refused.body.toString('utf8')) as RowPatch;

		const ratio = fullOpenMs > 0 ? structuralUpdateMs / fullOpenMs : 1;
		report({
			sourceMiB,
			status: ratio <= 0.25 ? 'ok' : 'failed',
			rows: rows.length,
			fullOpen: { openMs, rowsMs, totalMs: fullOpenMs },
			valueEdit: {
				updateMs: valueUpdateMs,
				ratioToFullOpen: Number((valueUpdateMs / Math.max(1, fullOpenMs)).toFixed(4))
			},
			structuralEdit: {
				updateMs: structuralUpdateMs,
				ratioToFullOpen: Number(ratio.toFixed(4)),
				gate: '<= 0.25',
				passes: ratio <= 0.25,
				reparse: structuralReparse
			},
			refusedStructuralEdit: {
				updateMs: refusedUpdateMs,
				ratioToFullOpen: Number((refusedUpdateMs / Math.max(1, fullOpenMs)).toFixed(4)),
				reparse: refusedPatch.reparse,
				reason: refusedPatch.reparseReason
			},
			retainedMiB: Math.round(retainedBytes() / 1048576)
		});
		await client.request('doc.close', { docId });
		await client.request('shutdown');
		if (ratio > 0.25) {
			process.exitCode = 1;
		}
	} finally {
		client.dispose();
	}
}

main().catch((error: unknown) => {
	report({
		sourceMiB: 0,
		status: 'failed',
		reason: error instanceof Error ? error.message : String(error)
	});
	process.exit(1);
});
