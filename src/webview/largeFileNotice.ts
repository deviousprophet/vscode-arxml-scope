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
import {
	isLargeFileNoticeContent,
	type LargeFileNoticeProviderToWebview,
	type LargeFileNoticeWebviewToProvider
} from '../webviewProtocol';

function setText(id: string, value: string): void {
	const element = document.getElementById(id);
	if (element !== null) {
		element.textContent = value;
	}
}

export function showNotice(content: LargeFileNoticeProviderToWebview): void {
	setText('large-file-name', content.name);
	setText('large-file-message', content.message);
	setText('large-file-limit', `ECUC editor warning limit: ${content.limitMiB} MiB`);
	document.body.dataset.warning = content.warning;
}

function mount(): void {
	document.getElementById('large-file-open')?.addEventListener('click', () => {
		postToHost({ type: 'largeFileNoticeAction', action: 'open' } satisfies LargeFileNoticeWebviewToProvider);
	});
	document.getElementById('large-file-text')?.addEventListener('click', () => {
		postToHost({ type: 'largeFileNoticeAction', action: 'text' } satisfies LargeFileNoticeWebviewToProvider);
	});
	window.addEventListener('message', (event) => {
		if (isLargeFileNoticeContent(event.data)) {
			showNotice(event.data);
		}
	});
	postToHost({ type: 'ready' } satisfies LargeFileNoticeWebviewToProvider);
}

mount();
