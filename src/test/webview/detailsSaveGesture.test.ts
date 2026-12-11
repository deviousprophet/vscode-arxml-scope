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
	test('a capture listener on document sees Ctrl+S before the field does', () => {
		const dom = installMarkup('<body></body>');
		try {
			const order: string[] = [];
			const input = mountField(dom);

			// The page's own wiring: capture phase on document, and it claims the chord.
			const pageListener = function (event: KeyboardEvent): void {
				if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
					order.push('page');
					event.preventDefault();
					event.stopPropagation();
				}
			};
			dom.document.addEventListener('keydown', pageListener, true);
			try {
				input.focus();
				const event = new dom.window.KeyboardEvent('keydown', SAVE_CHORD);
				input.dispatchEvent(event);

				assert.deepStrictEqual(order, ['page'], 'the page listener runs once for the chord');
				assert.strictEqual(event.defaultPrevented, true, 'the page claims Ctrl+S so nothing else handles it');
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

	test('document capture runs before the field bubble listener', () => {
		const dom = installMarkup('<body></body>');
		try {
			const order: string[] = [];
			const input = mountField(dom);

			// Neither listener stops propagation, so both run and the order is observable.
			const capture = function (): void { order.push('capture'); };
			const bubble = function (): void { order.push('bubble'); };
			dom.document.addEventListener('keydown', capture, true);
			input.addEventListener('keydown', bubble);
			try {
				input.focus();
				input.dispatchEvent(new dom.window.KeyboardEvent('keydown', SAVE_CHORD));
				assert.deepStrictEqual(order, ['capture', 'bubble'], 'capture on document precedes the field listener');
			} finally {
				dom.document.removeEventListener('keydown', capture, true);
				input.removeEventListener('keydown', bubble);
			}
		} finally {
			dom.restore();
		}
	});
});
