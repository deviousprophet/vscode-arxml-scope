import * as assert from 'assert';

import { dispatch, type Machine } from '../../core/stateMachine';

type TestState = 'idle' | 'busy' | 'done';
type TestEvent = 'start' | 'finish' | 'reset' | 'cancel';

/** A three-state table with a hole in every row, so the edges are not uniform. */
const machine: Machine<TestState, TestEvent> = {
  initial: 'idle',
  states: ['idle', 'busy', 'done'],
  transitions: {
    idle: { start: 'busy', reset: 'idle' },
    busy: { finish: 'done', cancel: 'idle' },
    done: { reset: 'idle' },
  },
};

const events: readonly TestEvent[] = ['start', 'finish', 'reset', 'cancel'];

suite('core/stateMachine dispatch', () => {
  test('every declared edge reaches the state its row names', () => {
    let edges = 0;
    for (const state of machine.states) {
      const row = machine.transitions[state];
      for (const event of Object.keys(row) as TestEvent[]) {
        edges += 1;
        assert.deepStrictEqual(dispatch(machine, state, event), { ok: true, state: row[event] });
      }
    }
    assert.strictEqual(edges, 5, 'the fixture declares five edges');
  });

  test('an illegal event is refused on every state and names where it was tried', () => {
    for (const state of machine.states) {
      const row = machine.transitions[state];
      const illegal = events.filter((event) => !(event in row));
      assert.ok(illegal.length > 0, `${state} has at least one event it does not accept`);
      for (const event of illegal) {
        assert.deepStrictEqual(dispatch(machine, state, event), { ok: false, from: state, event });
      }
    }
  });

  test('an event outside the vocabulary is refused rather than thrown', () => {
    const stranger = 'teleport' as TestEvent;
    assert.deepStrictEqual(dispatch(machine, 'busy', stranger), {
      ok: false,
      from: 'busy',
      event: 'teleport',
    });
  });

  test('states covers the table keys and contains the initial state', () => {
    assert.deepStrictEqual(
      [...machine.states].sort(),
      Object.keys(machine.transitions).sort(),
      'every state has a row and every row belongs to a declared state'
    );
    assert.ok(machine.states.includes(machine.initial), 'the initial state is declared');
  });

  test('dispatch is pure: the same input always answers the same', () => {
    const first = dispatch(machine, 'idle', 'start');
    const second = dispatch(machine, 'idle', 'start');
    assert.deepStrictEqual(first, second);
    assert.deepStrictEqual(dispatch(machine, 'busy', 'cancel'), { ok: true, state: 'idle' });
  });

  test('a state may accept the event that keeps it where it is', () => {
    assert.deepStrictEqual(dispatch(machine, 'idle', 'reset'), { ok: true, state: 'idle' });
    assert.deepStrictEqual(dispatch(machine, 'done', 'reset'), { ok: true, state: 'idle' });
  });
});
