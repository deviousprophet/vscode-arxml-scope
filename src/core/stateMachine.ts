/**
 * One transition table and the only function that reads it.
 *
 * A machine is data: the states, the state it starts in, and one edge per
 * (state, event). Nothing here knows what the states mean — the caller owns that
 * vocabulary and the effects that follow a transition.
 *
 * `dispatch` is total. An edge the table does not declare returns
 * `{ ok: false, from, event }` instead of throwing, so a caller can treat "this
 * event is not legal here" as an observable outcome and keep the old state.
 *
 * Pure: no imports, no side effects, no view of the DOM.
 */

export interface Machine<S extends string, E extends string> {
	/** The state a fresh instance starts in. */
	readonly initial: S;
	/** Every state the table declares; tests drive each one through it. */
	readonly states: readonly S[];
	/** The declared edges: `transitions[state][event]` is the next state. */
	readonly transitions: Readonly<Record<S, Readonly<Partial<Record<E, S>>>>>;
}

export type Transition<S extends string, E extends string = string> =
	| { readonly ok: true; readonly state: S }
	| { readonly ok: false; readonly from: S; readonly event: E };

/**
 * Compile-time exhaustiveness guard: a `switch` or `if` chain that leaves a
 * member of a union unhandled cannot pass this call without a type error.
 */
export function assertNever(value: never): never {
	throw new Error('Unhandled union member: ' + JSON.stringify(value));
}

/**
 * The state `machine` moves to from `state` on `event`, or a refusal naming the
 * state and event that had no row. The input state is never mutated.
 */
export function dispatch<S extends string, E extends string>(
	machine: Machine<S, E>,
	state: S,
	event: E
): Transition<S, E> {
	const row: Readonly<Partial<Record<E, S>>> | undefined = machine.transitions[state];
	const next: S | undefined = row === undefined ? undefined : row[event];
	if (next === undefined) {
		return { ok: false, from: state, event: event };
	}
	return { ok: true, state: next };
}
