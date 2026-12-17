/**
 * Starts and validates the Rust engine process.
 *
 * A missing, unstartable or wrong-protocol engine is an activation error: there is
 * no TypeScript fallback and no engine-selection setting. Once started, the
 * supervisor owns restarts, so the rest of the host keeps one `CoreEngine`.
 */
import {
	engineBinaryPath,
	EngineClient,
	EngineError,
	type EngineSpawner
} from './engineClient';
import { createEngineSupervisor } from './engineSupervisor';
import type { CoreEngine } from './coreEngine';
import { validateHandshake } from './engineHandshake';

export type { EngineSpawner };
export { validateHandshake };

/** Platforms this build ships an engine binary for. */
const SUPPORTED_TARGETS = ['linux-x64', 'win32-x64'] as const;

/** True when this build ships an engine for the host platform and architecture. */
export function isSupportedPlatform(platform: string, arch: string = process.arch): boolean {
	return (SUPPORTED_TARGETS as readonly string[]).includes(`${platform}-${arch}`);
}

/** The packaged engine binary for one platform/architecture. */
export function enginePath(
	root: string,
	platform: string = process.platform,
	arch: string = process.arch
): string {
	return engineBinaryPath(root, platform, arch);
}

/** True when this build has an engine for the target. */
function isSupportedTarget(platform: string, arch: string): boolean {
	return (SUPPORTED_TARGETS as readonly string[]).includes(`${platform}-${arch}`);
}

async function startProcess(
	binary: string,
	root: string,
	onExit?: (error: EngineError) => void
): Promise<EngineClient> {
	return EngineClient.start({ binary, root, onExit });
}

/** Starts the process and turns every failure into one activation error. */
async function startClient(
	start: EngineSpawner,
	binary: string,
	root: string,
	onExit?: (error: EngineError) => void
): Promise<EngineClient> {
	try {
		return await start(binary, root, onExit);
	} catch (error) {
		throw startFailure(error, binary);
	}
}

function startFailure(error: unknown, binary: string): Error {
	if (isMissingBinary(error)) {
		return new Error(
			`ARXML Scope could not start its Rust engine because ${binary} is missing from this install. Reinstall or update the extension, then run "ARXML Scope: Restart Engine" or click Reload`,
			{ cause: error }
		);
	}
	if (isProtocolMismatch(error)) {
		return new Error(
			'ARXML Scope could not start its Rust engine because the engine version does not match this extension. Reinstall or update the extension, then run "ARXML Scope: Restart Engine" or click Reload',
			{ cause: error }
		);
	}
	return new Error(
		'ARXML Scope could not start its Rust engine. Open the ARXML Scope output channel for details, or reinstall the extension',
		{ cause: error }
	);
}

function isMissingBinary(error: unknown): boolean {
	return error instanceof EngineError && /not built/.test(error.message);
}

function isProtocolMismatch(error: unknown): boolean {
	return error instanceof EngineError && /protocol/.test(error.message);
}

/**
 * Resolves the required engine. Spawns the process and completes the handshake, so
 * a bad binary or a protocol drift fails activation before any service starts.
 */
export async function resolveEngine(
	root: string,
	platform: string = process.platform,
	arch: string = process.arch,
	start: EngineSpawner = startProcess
): Promise<CoreEngine> {
	if (!isSupportedTarget(platform, arch)) {
		const unsupported = platform === 'darwin' ? '; macOS is not supported' : '';
		throw new Error(
			`ARXML Scope has no Rust engine for ${platform}-${arch}. ` +
				`This build supports ${SUPPORTED_TARGETS.join(', ')}${unsupported}. ` +
				'Use Windows x64 or Linux x64, or reinstall the extension'
		);
	}
	const binary = enginePath(root, platform, arch);
	const spawn: EngineSpawner = (target, workspace, onExit) =>
		startClient(start, target, workspace, onExit);
	return createEngineSupervisor({ binary, root, start: spawn });
}
