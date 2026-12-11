/**
 * The Details panel has no save command of its own: the editor page binds
 * `Ctrl+S` on `document` in the capture phase, so it runs before this
 * component's own `input` keydown listener and the panel cannot swallow the
 * chord. Two audits misread the missing commit path as a defect, so the
 * property is pinned here rather than left to the spec prose.
 */
import * as assert from 'assert';
import { detailsValueInput, resetDetailsEditorState, setDetailsEditorHost } from '../../webview/components/detailsEditor/detailsEditor';
import { installMarkup } from './pageTestUtils';

const SAVE_CHORD = { key: 's', ctrlKey: true, bubbles: true, cancelable: true };

function row(overrides: Record<string, unknown> = {}): any {
	return {
		id: 'p1',
		kind: 'parameter',
		label: 'IniValue',
		value: '63',
		parameterType: 'Integer',
		valueKind: 'numeric',
		shortName: '',
		definitionRef: '/P/M/C/IniValue',
		meta: [],
		hasChildren: false,
		...overrides
	};
}

function host(): any {
	return {
		getRow: (id: string) => (id === 'p1' ? row() : undefined),
		getSelectedId: () => 'p1',
		isDetailsTab: () => true,
		showTab: () => undefined,
		showSection: () => undefined,
		renderedItem: () => undefined,
		selectItem: () => undefined,
		setSelection: () => undefined,
		postSelect: () => undefined,
		focusRow: () => true,
		updateInspector: () => undefined,
		commitEdit: () => undefined
	};
}

function mountField(dom: ReturnType<typeof installMarkup>): HTMLInputElement {
	resetDetailsEditorState();
	setDetailsEditorHost(host());
	const container = detailsValueInput(row(), { type: 'Integer' });
	dom.document.body.appendChild(container);
	return container.querySelector('input') as HTMLInputElement;
}

suite('Details panel save gesture', () => {
	test('the real field lets the chord reach a document-capture listener', () => {
		const dom = installMarkup('<body></body>');
		try {
			const seen: KeyboardEvent[] = [];
			const input = mountField(dom);

			// Stands in for the page's listener: capture phase on document, claims the chord.
			const pageListener = function (event: KeyboardEvent): void {
				if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
					seen.push(event);
					event.preventDefault();
					event.stopPropagation();
				}
			};
			dom.document.addEventListener('keydown', pageListener, true);
			try {
				input.focus();
				const event = new dom.window.KeyboardEvent('keydown', SAVE_CHORD);
				input.dispatchEvent(event);

				assert.strictEqual(seen.length, 1, 'the field must not swallow the chord before a capture listener sees it');
				assert.strictEqual(seen[0].ctrlKey, true, 'the listener sees the modifier intact');
				assert.strictEqual(event.defaultPrevented, true, 'the listener is free to claim it');
			} finally {
				dom.document.removeEventListener('keydown', pageListener, true);
			}
		} finally {
			dom.restore();
		}
	});

	test('the panel does not claim Ctrl+S itself', () => {
		const dom = installMarkup('<body></body>');
		try {
			const input = mountField(dom);
			input.focus();
			const event = new dom.window.KeyboardEvent('keydown', SAVE_CHORD);
			input.dispatchEvent(event);
			assert.strictEqual(event.defaultPrevented, false, 'with no page listener the chord stays open');
		} finally {
			dom.restore();
		}
	});

});
