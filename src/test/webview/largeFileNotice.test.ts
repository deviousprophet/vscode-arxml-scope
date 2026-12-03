import * as assert from 'assert';

import { largeFileNoticeShell } from '../../host/webviewShell';

const assets = {
	cspSource: 'https://webview.test',
	scriptUri: 'https://webview.test/largeFileNotice.js',
	styleUri: 'https://webview.test/largeFileNotice.css',
	workerUri: 'https://webview.test/monaco.worker.js',
	nonce: 'test-nonce',
};

suite('large-file notice page', () => {
	test('is a static page with the same two explicit actions', () => {
		const html = largeFileNoticeShell(assets);
		assert.match(html, /id="large-file-open"[^>]*>Open Anyway</);
		assert.match(html, /id="large-file-text"[^>]*>Open in Text Editor</);
		assert.match(html, /id="large-file-message"/);
		assert.match(html, /largeFileNotice\.js/);
		assert.match(html, /largeFileNotice\.css/);
		assert.doesNotMatch(html, /<script(?![^>]*src=)[^>]*>[\s\S]*?<\/script>/, 'no inline page script');
	});
});
