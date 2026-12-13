import type { Machine } from '../../core/stateMachine';

/**
 * Engine health: the data the status command prints and the host tests assert on.
 *
 * Pure: no `vscode` import, so the formatter and the supervisor are testable without
 * an extension host.
 */

export type EngineProcessState = 'starting' | 'running' | 'restarting' | 'failed' | 'disposed';

/**
 * The legal transitions between process states. The event is the state being
 * entered, so a call site reads as "move to running" rather than guessing an
 * event name. `disposed` is terminal: a supervisor that has been shut down
 * cannot be revived, and any transition this table does not declare is refused
 * by `dispatch` instead of applied.
 */
export const engineProcessMachine: Machine<EngineProcessState, EngineProcessState> = {
	initial: 'starting',
	states: ['starting', 'running', 'restarting', 'failed', 'disposed'],
	transitions: {
		starting: { starting: 'starting', running: 'running', restarting: 'restarting', failed: 'failed', disposed: 'disposed' },
		running: { running: 'running', restarting: 'restarting', failed: 'failed', disposed: 'disposed' },
		restarting: { starting: 'starting', running: 'running', restarting: 'restarting', failed: 'failed', disposed: 'disposed' },
		failed: { failed: 'failed', restarting: 'restarting', disposed: 'disposed' },
		disposed: { disposed: 'disposed' }
	}
};

/** One state transition; `error` is present when the transition follows a failure. */
export interface EngineStateChange {
	state: EngineProcessState;
	error?: string;
}

export type EngineStateListener = (change: EngineStateChange) => void;

export interface EngineHealth {
	state: EngineProcessState;
	/** Version reported by the handshake, when a process has run. */
	version?: string;
	protocol: number;
	pid?: number;
	uptimeMs: number;
	/** Processes spawned after the first one. */
	restarts: number;
	openDocuments: number;
	pendingRequests: number;
	/** Resident memory of the engine process when the platform exposes it. */
	memoryBytes?: number;
	lastError?: string;
}

function formatBytes(bytes: number): string {
	const mib = bytes / (1024 * 1024);
	return mib >= 10 ? `${Math.round(mib)} MiB` : `${mib.toFixed(1)} MiB`;
}

function formatUptime(uptimeMs: number): string {
	if (uptimeMs < 1000) {
		return `${Math.round(uptimeMs)} ms`;
	}
	const seconds = Math.floor(uptimeMs / 1000);
	if (seconds < 60) {
		return `${seconds} s`;
	}
	const minutes = Math.floor(seconds / 60);
	return `${minutes} min ${seconds % 60} s`;
}

function formatMemory(bytes: number | undefined): string {
	return bytes === undefined ? 'unavailable on this platform' : formatBytes(bytes);
}

/** The status command's text: stable field order, one field per line. */
export function formatEngineHealth(health: EngineHealth): string {
	const lines = [
		`state:            ${health.state}`,
		`engine version:   ${health.version ?? 'unknown'}`,
		`protocol:         ${health.protocol}`,
		`pid:              ${health.pid ?? 'none'}`,
		`uptime:           ${formatUptime(health.uptimeMs)}`,
		`restarts:         ${health.restarts}`,
		`open documents:   ${health.openDocuments}`,
		`pending requests: ${health.pendingRequests}`,
		`memory:           ${formatMemory(health.memoryBytes)}`,
		`last error:       ${health.lastError ?? 'none'}`
	];
	return lines.join('\n');
}
