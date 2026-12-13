/**
 * The engine's process states already existed as a union; the transitions between
 * them were applied by eight `setState` calls with nothing checking legality, so
 * `disposed` could be revived and `failed` could jump to `running`.
 */
import * as assert from 'assert';
import { dispatch } from '../../core/stateMachine';
import { engineProcessMachine, type EngineProcessState } from '../../host/engine/engineHealth';

const ALL: readonly EngineProcessState[] = ['starting', 'running', 'restarting', 'failed', 'disposed'];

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
});
