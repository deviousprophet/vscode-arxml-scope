/**
 * Open-time size policy for the ECUC editor and the semantic diff.
 *
 * The policy only warns: it never says a document cannot be opened, and it does
 * not stand in for any other limit. Indexing keeps `arxmlScope.index.maxFileSizeMB`
 * and validation keeps its own settings; both run whatever this decision says.
 *
 * The host evaluates it once when a custom editor resolves, so edits and
 * refreshes never re-prompt. `Open Anyway` always continues with the normal
 * editor path, and the text editor is only reached by an explicit choice.
 */

/** Default soft warning limit for one document opened in the ECUC editor. */
export const DEFAULT_LARGE_FILE_LIMIT_MB = 20;

/** Warning limit above which the editor is described as possibly unresponsive. */
export const HARD_LARGE_FILE_LIMIT_MB = 50;

/** Per-side warning limit for the semantic diff. */
export const DEFAULT_DIFF_LARGE_FILE_LIMIT_MB = 50;

/** Lowest accepted user limit; zero or a negative value falls back to the default. */
const MIN_LARGE_FILE_LIMIT_MB = 1;
/** The VS Code extension-host text-document sync ceiling. */
const MAX_LARGE_FILE_LIMIT_MB = 50;

const BYTES_PER_MIB = 1024 * 1024;

type OpenWarning = 'none' | 'large' | 'hard';

export interface OpenSizeDecision {
	/** `none` means the normal open path runs without a warning. */
	warning: OpenWarning;
	bytes: number;
	/** The limit this warning is measured against, in bytes. */
	limitBytes: number;
	/** The limit this warning is measured against, in MiB. */
	limitMB: number;
	/** The document size shown to the reader, in MiB. */
	sizeMiB: string;
	/** Reader-facing sentence; empty below the soft limit. */
	message: string;
}

interface LargeFileLimits {
	/** `arxmlScope.ecuc.largeFileLimitMB`; absent or invalid uses the default. */
	limitMB?: number;
}

interface DiffOpenDecision {
	warning: boolean;
	/** The larger side, or absent when neither side is over the limit. */
	side: 'left' | 'right' | undefined;
	bytes: number;
	limitBytes: number;
	limitMB: number;
	sizeMiB: string;
	message: string;
}

/** The soft limit, normalized to a positive number of MiB; invalid input uses `fallback`. */
export function normalizedLimitMB(value: number | undefined, fallback: number = DEFAULT_LARGE_FILE_LIMIT_MB): number {
	if (value === undefined || !Number.isFinite(value) || value < MIN_LARGE_FILE_LIMIT_MB) {
		return fallback;
	}
	return value;
}

/** The editor soft limit, clamped to the VS Code text-document sync ceiling. */
export function editorLimitMB(value: number | undefined): number {
	return Math.min(normalizedLimitMB(value), MAX_LARGE_FILE_LIMIT_MB);
}

/**
 * The hard warning limit. A user limit above the standard hard limit scales it
 * to twice the soft limit, so raising the soft limit never makes the hard tier
 * lower than the soft one.
 */
export function hardLimitMB(softLimitMB: number): number {
	return Math.max(HARD_LARGE_FILE_LIMIT_MB, Math.min(softLimitMB, MAX_LARGE_FILE_LIMIT_MB));
}

export function formatMiB(bytes: number): string {
	return (bytes / BYTES_PER_MIB).toFixed(1);
}

function largeMessage(bytes: number, limitMB: number): string {
	return `This file is ${formatMiB(bytes)} MiB, above the ${limitMB} MiB ECUC editor warning limit. Opening it may take a while and use a lot of memory.`;
}

function hardMessage(bytes: number, limitMB: number): string {
	return `This file is ${formatMiB(bytes)} MiB, above the ${limitMB} MiB ECUC editor warning limit. Opening a file this large may make the editor unresponsive.`;
}

/** Decide the warning tier for one document. Never refuses the open. */
export function decisionFor(bytes: number, limits: LargeFileLimits = {}): OpenSizeDecision {
	const limitMB = editorLimitMB(limits.limitMB);
	const hardMB = hardLimitMB(limitMB);
	const sizeMiB = formatMiB(bytes);
	if (bytes > hardMB * BYTES_PER_MIB) {
		return {
			warning: 'hard',
			bytes,
			limitBytes: hardMB * BYTES_PER_MIB,
			limitMB: hardMB,
			sizeMiB,
			message: hardMessage(bytes, hardMB),
		};
	}
	if (bytes > limitMB * BYTES_PER_MIB) {
		return {
			warning: 'large',
			bytes,
			limitBytes: limitMB * BYTES_PER_MIB,
			limitMB,
			sizeMiB,
			message: largeMessage(bytes, limitMB),
		};
	}
	return { warning: 'none', bytes, limitBytes: limitMB * BYTES_PER_MIB, limitMB, sizeMiB, message: '' };
}

/**
 * Decide the diff warning for a pair. The diff has its own per-side limit and a
 * single tier; `Open Anyway` always continues to the panel.
 */
function diffWarningSide(
	leftBytes: number,
	rightBytes: number,
	limitBytes: number
): 'left' | 'right' {
	if (leftBytes <= limitBytes) {
		return 'right';
	}
	if (rightBytes <= limitBytes || leftBytes >= rightBytes) {
		return 'left';
	}
	return 'right';
}

export function diffDecisionFor(
	leftBytes: number,
	rightBytes: number,
	limitMB: number = DEFAULT_DIFF_LARGE_FILE_LIMIT_MB
): DiffOpenDecision {
	const limit = normalizedLimitMB(limitMB, DEFAULT_DIFF_LARGE_FILE_LIMIT_MB);
	const limitBytes = limit * BYTES_PER_MIB;
	const overLeft = leftBytes > limitBytes;
	const overRight = rightBytes > limitBytes;
	if (!overLeft && !overRight) {
		return { warning: false, side: undefined, bytes: Math.max(leftBytes, rightBytes), limitBytes, limitMB: limit, sizeMiB: formatMiB(Math.max(leftBytes, rightBytes)), message: '' };
	}
	const side = diffWarningSide(leftBytes, rightBytes, limitBytes);
	const bytes = side === 'left' ? leftBytes : rightBytes;
	return {
		warning: true,
		side,
		bytes,
		limitBytes,
		limitMB: limit,
		sizeMiB: formatMiB(bytes),
		message: `The ${side} file is ${formatMiB(bytes)} MiB, above the ${limit} MiB semantic diff warning limit. The diff may open slowly and use a lot of memory.`,
	};
}
