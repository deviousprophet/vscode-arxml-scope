/**
 * Open-time size policy for the semantic diff.
 *
 * The diff has one explicit warning; the ECUC editor itself has no size gate, so
 * every document opens in the custom editor. Indexing and validation keep their
 * own settings.
 */
/** Per-side warning limit for the semantic diff. */
export const DEFAULT_DIFF_LARGE_FILE_LIMIT_MB = 50;
const BYTES_PER_MIB = 1024 * 1024;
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
export function formatMiB(bytes: number): string {
	return (bytes / BYTES_PER_MIB).toFixed(1);
}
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
/**
 * Decide the diff warning for a pair. The diff has its own per-side limit and a
 * single tier; `Open Anyway` always continues to the panel.
 */
export function diffDecisionFor(
	leftBytes: number,
	rightBytes: number
): DiffOpenDecision {
	const limit = DEFAULT_DIFF_LARGE_FILE_LIMIT_MB;
	const limitBytes = limit * BYTES_PER_MIB;
	const overLeft = leftBytes > limitBytes;
	const overRight = rightBytes > limitBytes;
	if (!overLeft && !overRight) {
		return {
			warning: false,
			side: undefined,
			bytes: Math.max(leftBytes, rightBytes),
			limitBytes,
			limitMB: limit,
			sizeMiB: formatMiB(Math.max(leftBytes, rightBytes)),
			message: '',
		};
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
