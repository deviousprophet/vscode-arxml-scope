/**
 * Host-side boot watchdog for the ECUC webview.
 *
 * A page whose script never runs cannot report its own failure, so the absence of
 * the `ready` message is the only signal the host has. Kept out of the provider so
 * the timeout path is testable without a live panel.
 */
export interface BootWatchdog {
	/** The page reported that it booted; no warning is due. */
	settle(): void;
	/** The panel went away before the page reported in. */
	dispose(): void;
}

/**
 * Calls `onSilent` once when nothing settles the watchdog within `timeoutMs`.
 * `settle` and `dispose` both cancel the pending warning; a settled or disposed
 * watchdog never fires.
 */
export function watchBoot(onSilent: () => void, timeoutMs: number): BootWatchdog {
	let done = false;
	const timer = setTimeout(() => {
		if (done) {
			return;
		}
		done = true;
		onSilent();
	}, timeoutMs);
	const stop = (): void => {
		if (done) {
			return;
		}
		done = true;
		clearTimeout(timer);
	};
	return { settle: stop, dispose: stop };
}


export interface BootPhases {
	/** The script started executing; switch from the script timeout to the ready timeout. */
	scriptStarted(): void;
	/** The page is still streaming rows; restart the ready timeout while work continues. */
	progress(): void;
	/** The editor is ready; settle both phases. */
	ready(): void;
	/** The panel went away. */
	dispose(): void;
}

/**
 * Two-phase boot: the script timeout catches a page that never ran; the ready
 * timeout catches a script that started but never finished mounting the editor.
 */
export function watchBootPhases(
	onSilent: { script: () => void; ready: () => void },
	scriptTimeoutMs: number,
	readyTimeoutMs: number
): BootPhases {
	let done = false;
	let readyTimer: ReturnType<typeof setTimeout> | undefined;
	let scriptTimer: ReturnType<typeof setTimeout> | undefined;
	const finish = (callback: () => void): void => {
		if (done) {
			return;
		}
		done = true;
		if (scriptTimer !== undefined) {
			clearTimeout(scriptTimer);
			scriptTimer = undefined;
		}
		if (readyTimer !== undefined) {
			clearTimeout(readyTimer);
			readyTimer = undefined;
		}
		callback();
	};
	scriptTimer = setTimeout(() => finish(onSilent.script), scriptTimeoutMs);
	const armReadyTimer = (): void => {
		if (readyTimer !== undefined) {
			clearTimeout(readyTimer);
		}
		readyTimer = setTimeout(() => finish(onSilent.ready), readyTimeoutMs);
	};
	return {
		scriptStarted(): void {
			if (done) {
				return;
			}
			clearTimeout(scriptTimer);
			armReadyTimer();
		},
		progress(): void {
			if (done) {
				return;
			}
			clearTimeout(scriptTimer);
			armReadyTimer();
		},
		ready(): void {
			finish(() => undefined);
		},
		dispose(): void {
			finish(() => undefined);
		}
	};
}
