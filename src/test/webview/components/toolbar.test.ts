/**
 * Toolbar component: the editor and diff strips own their markup, order,
 * accessible names and the button wiring. The actions arrive as callbacks.
 */
import * as assert from 'assert';

import {
	DiffToolbar,
	EditorToolbar,
	renderDiffToolbarHtml,
	renderEditorToolbarHtml,
} from '../../../webview/components/toolbar/toolbar';
import { webviewCss } from '../cssTestUtils';
import { installMarkup } from '../pageTestUtils';

suite('Toolbar component', () => {
	test('the editor strip puts Collapse/Expand left and Sidebar right', () => {
		const html = renderEditorToolbarHtml();
		assert.ok(html.startsWith('<div class="toolbar">'));
		assert.ok(html.indexOf('id="collapse-all"') < html.indexOf('id="expand-all"'));
		assert.ok(html.indexOf('id="expand-all"') < html.indexOf('class="grow"'));
		assert.ok(html.indexOf('class="grow"') < html.indexOf('id="toggle-sidebar"'));
		// The dirty status sits after the actions so a draft never moves them.
		assert.ok(html.indexOf('id="expand-all"') < html.indexOf('id="editor-dirty-status"'));
		assert.ok(html.indexOf('id="editor-dirty-status"') < html.indexOf('class="grow"'));
		const buttons = html.match(/<button[^>]*class="tool diff-tool[^"]*"[\s\S]*?<\/button>/g) ?? [];
		assert.strictEqual(buttons.length, 3, 'three icon-over-label actions');
		for (const button of buttons) {
			assert.ok(button.includes('<svg'), `icon missing: ${button}`);
			assert.ok(button.includes('width="18"'), `18px icon missing: ${button}`);
			assert.ok(button.includes('<span class="lbl">'), `label missing: ${button}`);
			assert.ok(button.includes('title='), `title missing: ${button}`);
		}
		assert.ok(/id="toggle-sidebar"[^>]*class="tool diff-tool tool-quiet"/.test(html));
		assert.ok(/id="toggle-sidebar"[^>]*aria-pressed="true"/.test(html));
		assert.ok(/id="toggle-sidebar"[^>]*title="Hide sidebar"/.test(html));
		assert.ok(/id="toggle-sidebar"[^>]*aria-label="Sidebar"/.test(html));
		assert.ok(html.includes('<span class="lbl">Sidebar</span>'));
		assert.ok(!/id="collapse-all"[^>]*aria-pressed/.test(html), 'Collapse is a one-shot action');
		assert.ok(!/id="expand-all"[^>]*aria-pressed/.test(html), 'Expand is a one-shot action');
		assert.ok(!html.includes('id="show-details"'), 'the duplicated Details action is gone');
		assert.ok(!html.includes('<span class="lbl">Details</span>'), 'no Details toolbar label');
		assert.ok(/id="collapse-all"[^>]*aria-label="Collapse every container"/.test(html));
		assert.ok(/id="expand-all"[^>]*aria-label="Expand every container"/.test(html));
		assert.ok(html.includes('<span class="lbl">Collapse</span>'));
		assert.ok(html.includes('<span class="lbl">Expand</span>'));
		assert.ok(!/style="/.test(html), 'no inline styles');
		assert.ok(!/(?:#[0-9a-fA-F]{3,8}\b|rgba?\()/.test(html), 'icons use currentColor, not literal colours');
	});

	test('the diff strip groups view, context, matching and navigation with dividers', () => {
		const html = renderDiffToolbarHtml();
		assert.ok(html.indexOf('class="toolbar-left"') < html.indexOf('class="toolbar-right"'));
		const left = html.slice(html.indexOf('class="toolbar-left"'), html.indexOf('class="toolbar-right"'));
		assert.ok(left.indexOf('id="diff-view-all"') < left.indexOf('id="diff-view-diff"'));
		assert.ok(left.indexOf('id="diff-view-diff"') < left.indexOf('id="diff-context"'));
		assert.ok(left.indexOf('id="diff-context"') < left.indexOf('id="diff-mode-semantic"'));
		assert.ok(left.indexOf('id="diff-mode-semantic"') < left.indexOf('id="diff-mode-strict"'));
		assert.ok(left.indexOf('id="diff-mode-strict"') < left.indexOf('id="diff-prev"'));
		assert.ok(left.indexOf('id="diff-prev"') < left.indexOf('id="diff-next"'));
		assert.ok(left.indexOf('id="diff-next"') < left.indexOf('id="diff-merge"'));
		assert.ok(left.indexOf('id="diff-merge"') < left.indexOf('id="diff-swap"'));
		assert.ok(left.indexOf('id="diff-swap"') < left.indexOf('id="diff-collapse-all"'));
		assert.ok(left.indexOf('id="diff-collapse-all"') < left.indexOf('id="diff-expand-all"'));
		assert.strictEqual(left.split('toolbar-divider').length - 1, 5, 'five group dividers');
		assert.ok(left.includes('>Show diff<'), 'the label is Show diff');
		assert.ok(!html.includes('toolbar-center'), 'Swap is not a centred control');
		const right = html.slice(html.indexOf('class="toolbar-right"'));
		assert.ok(right.includes('id="diff-match-status"'));
		assert.ok(/id="diff-swap"[^>]*aria-label="Swap sides"/.test(html));
		assert.ok(/id="diff-swap"[^>]*aria-pressed="false"/.test(html));
		assert.ok(!html.includes('diff-summary'), 'the count summary is gone');
	});

	test('every main diff toolbar button has an icon over a label', () => {
		const html = renderDiffToolbarHtml();
		const buttons = html.match(/<button[^>]*class="tool diff-tool[^"]*"[\s\S]*?<\/button>/g) ?? [];
		assert.strictEqual(buttons.length, 11);
		for (const button of buttons) {
			assert.ok(button.includes('<svg'), `icon missing: ${button}`);
			assert.ok(button.includes('width="18"'), `18px icon missing: ${button}`);
			assert.ok(button.includes('<span class="lbl">'), `label missing: ${button}`);
			assert.ok(button.includes('title='), `title missing: ${button}`);
		}
		assert.ok(/id="diff-collapse-all"[^>]*aria-label="Collapse every container"/.test(html));
		assert.ok(/id="diff-expand-all"[^>]*aria-label="Expand every container"/.test(html));
		assert.ok(html.includes('<span class="lbl">Collapse</span>'));
		assert.ok(html.includes('<span class="lbl">Expand</span>'));
	});

	test('mount is idempotent and reports one action per click', () => {
		const dom = installMarkup(`<body>${renderEditorToolbarHtml()}</body>`);
		try {
			let collapsed = 0;
			let expanded = 0;
			let toggled = 0;
			const toolbar = new EditorToolbar({
				onCollapseAll: () => collapsed++,
				onExpandAll: () => expanded++,
				onToggleSidebar: () => toggled++,
			});
			toolbar.mount();
			toolbar.mount();
			dom.document.getElementById('collapse-all').click();
			dom.document.getElementById('expand-all').click();
			dom.document.getElementById('toggle-sidebar').click();
			assert.strictEqual(collapsed, 1);
			assert.strictEqual(expanded, 1);
			assert.strictEqual(toggled, 1);
		} finally {
			dom.restore();
		}
		assert.strictEqual(new DiffToolbar().mounted, false);
	});

	test('setSidebarHidden carries the pressed state, label and title both ways', () => {
		const dom = installMarkup(`<body>${renderEditorToolbarHtml()}</body>`);
		try {
			const toolbar = new EditorToolbar();
			const toggle = dom.document.getElementById('toggle-sidebar')!;
			assert.strictEqual(toggle.getAttribute('aria-pressed'), 'true');
			toolbar.setSidebarHidden(true);
			assert.strictEqual(toggle.getAttribute('aria-pressed'), 'false');
			assert.strictEqual(toggle.title, 'Show sidebar');
			assert.strictEqual(toggle.getAttribute('aria-label'), 'Sidebar');
			toolbar.setSidebarHidden(false);
			assert.strictEqual(toggle.getAttribute('aria-pressed'), 'true');
			assert.strictEqual(toggle.title, 'Hide sidebar');
			assert.strictEqual(toggle.getAttribute('aria-label'), 'Sidebar');
			toggle.remove();
			toolbar.setSidebarHidden(true);
		} finally {
			dom.restore();
		}
	});

	test('setStatus shows only blocked-row markers', () => {
		const dom = installMarkup(`<body>${renderEditorToolbarHtml()}</body>`);
		try {
			const toolbar = new EditorToolbar();
			const status = dom.document.getElementById('editor-dirty-status')!;
			assert.strictEqual(status.hidden, true, 'the marker starts hidden');
			assert.strictEqual(status.getAttribute('role'), 'status');
			assert.strictEqual(status.getAttribute('aria-live'), 'polite');
			toolbar.setStatus();
			assert.strictEqual(status.hidden, true, 'a valid dirty document has no chip');
			toolbar.setStatus({ text: 'Invalid value — not saved', title: 'Invalid integer', severity: 'error' });
			assert.strictEqual(status.hidden, false);
			assert.strictEqual(status.textContent, 'Invalid value — not saved');
			assert.strictEqual(status.title, 'Invalid integer');
			assert.strictEqual(status.classList.contains('invalid'), true);
			assert.strictEqual(status.classList.contains('warning'), false);
			toolbar.setStatus({ text: 'Save blocked — row removed', title: 'Row gone', severity: 'warning' });
			assert.strictEqual(status.textContent, 'Save blocked — row removed');
			assert.strictEqual(status.classList.contains('invalid'), false);
			assert.strictEqual(status.classList.contains('warning'), true);
			toolbar.setStatus();
			assert.strictEqual(status.hidden, true);
			assert.strictEqual(status.textContent, '');
			assert.strictEqual(status.classList.contains('invalid'), false);
			assert.strictEqual(status.classList.contains('warning'), false);
			status.remove();
			toolbar.setStatus({ text: 'Invalid value — not saved', title: 'Invalid integer', severity: 'error' });
		} finally {
			dom.restore();
		}
	});

	test('setViewMode writes the context disabled state, labels and titles both ways', () => {
		const dom = installMarkup(`<body>${renderDiffToolbarHtml()}</body>`);
		try {
			const toolbar = new DiffToolbar();
			const context = dom.document.getElementById('diff-context')!;
			toolbar.setViewMode(true);
			assert.strictEqual(context.hasAttribute('disabled'), false);
			assert.strictEqual(context.title, 'Show 5 unchanged lines above and below each difference');
			assert.strictEqual(context.getAttribute('aria-label'), 'Show 5 lines of context');
			toolbar.setViewMode(false);
			assert.strictEqual(context.getAttribute('disabled'), '');
			assert.strictEqual(context.getAttribute('aria-pressed'), 'false', 'an inert control is not pressed');
			assert.strictEqual(context.title, 'Context applies to Show diff');
			assert.strictEqual(context.getAttribute('aria-label'), 'Context applies to Show diff');
			assert.strictEqual(dom.document.getElementById('diff-view-all')!.getAttribute('aria-pressed'), 'true');
			assert.strictEqual(dom.document.getElementById('diff-view-diff')!.getAttribute('aria-pressed'), 'false');
			toolbar.setViewMode(true);
			assert.strictEqual(context.getAttribute('aria-pressed'), 'true', 'the preference returns with Show diff');
		} finally {
			dom.restore();
		}
	});

	test('setChangeSummary fills the status slot and yields to a pending switch', () => {
		const dom = installMarkup(`<body>${renderDiffToolbarHtml()}</body>`);
		try {
			const toolbar = new DiffToolbar();
			const status = dom.document.getElementById('diff-match-status')!;
			toolbar.setChangeSummary('4 changes (2 changed, 1 added, 1 removed)');
			assert.strictEqual(status.textContent, '4 changes (2 changed, 1 added, 1 removed)');
			toolbar.setMatchMode(false, true);
			assert.strictEqual(status.textContent, 'Switching to Strict…');
			toolbar.setMatchMode(false, false);
			assert.strictEqual(status.textContent, '4 changes (2 changed, 1 added, 1 removed)', 'the count returns after the switch');
			toolbar.setChangeSummary('');
			assert.strictEqual(status.textContent, '');
		} finally {
			dom.restore();
		}
	});

	test('setMatchMode carries the semantic pending state and tolerates missing buttons', () => {
		const dom = installMarkup(`<body>${renderDiffToolbarHtml()}</body>`);
		try {
			const toolbar = new DiffToolbar();
			toolbar.setMatchMode(true, true);
			assert.strictEqual(dom.document.getElementById('diff-mode-semantic')!.getAttribute('aria-busy'), 'true');
			assert.strictEqual(dom.document.getElementById('diff-mode-strict')!.getAttribute('aria-busy'), 'false');
			assert.strictEqual(dom.document.getElementById('diff-match-status')!.textContent, 'Switching to Semantic…');
			dom.document.getElementById('diff-mode-semantic')!.remove();
			dom.document.getElementById('diff-mode-strict')!.remove();
			dom.document.getElementById('diff-match-status')!.remove();
			toolbar.setMatchMode(false);
			toolbar.setViewMode(false);
		} finally {
			dom.restore();
		}
	});

	test('the diff toolbar reports view, mode, navigation, swap and context state', () => {
		const dom = installMarkup(`<body>${renderDiffToolbarHtml()}</body>`);
		try {
			const calls: string[] = [];
			const toolbar = new DiffToolbar({
				onViewAll: () => calls.push('all'),
				onViewDiff: () => calls.push('diff'),
				onPrev: () => calls.push('prev'),
				onNext: () => calls.push('next'),
				onCollapseAll: () => calls.push('collapse'),
				onExpandAll: () => calls.push('expand'),
				onSwap: () => calls.push('swap'),
				onMatchMode: (semantic) => calls.push(semantic ? 'semantic' : 'strict'),
				onContext: (active) => calls.push(`context:${active}`),
			});
			toolbar.mount();
			dom.document.getElementById('diff-view-all').click();
			dom.document.getElementById('diff-view-diff').click();
			toolbar.setViewMode(true);
			dom.document.getElementById('diff-mode-strict').click();
			dom.document.getElementById('diff-mode-semantic').click();
			dom.document.getElementById('diff-prev').click();
			dom.document.getElementById('diff-next').click();
			dom.document.getElementById('diff-collapse-all').click();
			dom.document.getElementById('diff-expand-all').click();
			dom.document.getElementById('diff-swap').click();
			dom.document.getElementById('diff-context').click();
			assert.deepStrictEqual(calls, ['all', 'diff', 'strict', 'semantic', 'prev', 'next', 'collapse', 'expand', 'swap', 'context:false']);
			assert.strictEqual(dom.document.getElementById('diff-view-diff').getAttribute('aria-pressed'), 'true');
			toolbar.setSwapped(true);
			assert.strictEqual(dom.document.getElementById('diff-swap').getAttribute('aria-pressed'), 'true');

			toolbar.setMatchMode(false, true);
			const semantic = dom.document.getElementById('diff-mode-semantic')!;
			const strict = dom.document.getElementById('diff-mode-strict')!;
			assert.strictEqual(semantic.getAttribute('aria-pressed'), 'false');
			assert.strictEqual(strict.getAttribute('aria-pressed'), 'true');
			assert.strictEqual(strict.getAttribute('aria-busy'), 'true');
			assert.strictEqual(semantic.getAttribute('aria-busy'), 'false');
			assert.strictEqual(
				dom.document.getElementById('diff-match-status')!.textContent,
				'Switching to Strict…'
			);
			toolbar.setMatchMode(true, false);
			assert.strictEqual(semantic.getAttribute('aria-pressed'), 'true');
			assert.strictEqual(strict.getAttribute('aria-pressed'), 'false');
			assert.strictEqual(strict.getAttribute('aria-busy'), 'false');
			assert.strictEqual(dom.document.getElementById('diff-match-status')!.textContent, '');

			toolbar.setContext(false);
			const context = dom.document.getElementById('diff-context')!;
			assert.strictEqual(context.getAttribute('aria-pressed'), 'false');
			toolbar.setContext(true);
			assert.strictEqual(context.getAttribute('aria-pressed'), 'true');

			toolbar.setViewMode(false);
			assert.strictEqual(context.hasAttribute('disabled'), true);
			toolbar.setViewMode(true);
			assert.strictEqual(context.hasAttribute('disabled'), false);
		} finally {
			dom.restore();
		}
	});

	test('the sidebar toggle is quiet and primary diff labels survive to 1041px', () => {
		const css = webviewCss('components', 'toolbar', 'toolbar.css');
		assert.ok(
			/\.tool-quiet\[aria-pressed="true"\]\s*\{[^}]*--vscode-toolbar-activeBackground/.test(css),
			'a view preference uses the quiet toolbar tint'
		);
		assert.ok(
			!/\.tool-quiet\[aria-pressed="true"\]\s*\{[^}]*inputOption-activeBackground/.test(css),
			'it never takes the saturated option fill'
		);
		assert.ok(
			/@media \(min-width: 1041px\) and \(max-width: 1399px\)[\s\S]*?\.tool-secondary \.lbl\s*\{[^}]*display:\s*none/.test(css),
			'secondary labels drop first and primary labels stay at 1082px'
		);
		assert.ok(!css.includes('max-width: 1150px'), 'the 1150px all-or-nothing breakpoint is gone');
	});
});
