/*
 * The open-time large-file notice page.
 *
 * The host writes this shell for a document above the configured warning limit.
 * The page fills its text from the `largeFileNotice` message, so the HTML stays
 * static and the file name never reaches markup. The two buttons are the only
 * ways out: `Open Anyway` asks the host to continue with the normal editor and
 * `Open in Text Editor` is the explicit text-editor choice. Dismissing the
 * modal leaves this page in place.
 */
import './styles/tokens.css';
import './styles/base.css';
import './largeFileNotice.css';
import { postToHost } from './vscodeApi';
import type { LargeFileNoticeContent } from '../webviewProtocol';

function setText(id: string, value: string): void {
	const element = document.getElementById(id);
	if (element !== null) {
		element.textContent = value;
	}
}

function hasNoticeShape(
	candidate: Partial<LargeFileNoticeContent>
): candidate is LargeFileNoticeContent {
	return (
		candidate.type === 'largeFileNotice' &&
		typeof candidate.name === 'string' &&
		typeof candidate.sizeMiB === 'string'
	);
}

function hasNoticeLimit(candidate: Partial<LargeFileNoticeContent>): boolean {
	return (
		typeof candidate.limitMiB === 'string' &&
		(candidate.warning === 'large' || candidate.warning === 'hard')
	);
}

function isNoticeContent(message: unknown): message is LargeFileNoticeContent {
	const candidate = message as Partial<LargeFileNoticeContent> | null | undefined;
	if (!candidate) {
		return false;
	}
	return hasNoticeShape(candidate) && hasNoticeLimit(candidate) && typeof candidate.message === 'string';
}

export function showNotice(content: LargeFileNoticeContent): void {
	setText('large-file-name', content.name);
	setText('large-file-message', content.message);
	setText('large-file-limit', `ECUC editor warning limit: ${content.limitMiB} MiB`);
	document.body.dataset.warning = content.warning;
}

function mount(): void {
	document.getElementById('large-file-open')?.addEventListener('click', () => {
		postToHost({ type: 'largeFileNoticeAction', action: 'open' });
	});
	document.getElementById('large-file-text')?.addEventListener('click', () => {
		postToHost({ type: 'largeFileNoticeAction', action: 'text' });
	});
	window.addEventListener('message', (event) => {
		if (isNoticeContent(event.data)) {
			showNotice(event.data);
		}
	});
	postToHost({ type: 'ready' });
}

mount();
