/**
 * Opt-in large diff stream regression. The dev-host invalid-frame failure is a
 * protocol stream failure, so this test drives the real engine directly with two
 * ~20 MB documents.
 *
 *   ARXML_LARGE_DIFF=1 npx vscode-test --grep "DIFF-20MB"
 */
import * as assert from 'assert';
import { buildEcucArxml } from '../benchmarks/ecucLargeFixture';
import { EngineClient } from '../../host/engine/engineClient';
import { createEngine } from '../../host/engine/coreEngine';
import { enginePath } from '../../host/engine/engineLoader';
import { repoRoot } from './testUtils';

suite('large diff stream', () => {
	test('DIFF-20MB: a 20 MB pair diffs without an invalid frame', async function (this: Mocha.Context) {
		if (!process.env.ARXML_LARGE_DIFF) {
			this.skip();
		}
		this.timeout(180_000);
		const leftText = buildEcucArxml('left', { moduleCount: 9 });
		const rightText = buildEcucArxml('right', { moduleCount: 9 });
		const client = await EngineClient.start({ binary: enginePath(repoRoot), root: repoRoot });
		const engine = createEngine(client, 'test');
		try {
			const leftId = await engine.openDocument(
				'file:///large-left.arxml',
				() => leftText,
				{ sort: 'all', sortExcept: [], conditions: {} }
			);
			const rightId = await engine.openDocument(
				'file:///large-right.arxml',
				() => rightText,
				{ sort: 'all', sortExcept: [], conditions: {} }
			);
			const diff = await engine.computeDiff(
				{ docId: leftId, name: 'left', path: 'left' },
				{ docId: rightId, name: 'right', path: 'right' },
				{ semanticMatching: true }
			);
			assert.ok(diff.rows.length > 0, 'the diff produced rows');
			assert.ok(diff.rows.length < 200_000, 'the stream is bounded');
		} finally {
			engine.dispose();
			client.dispose();
		}
	});
});
