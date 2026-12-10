/**
 * DetailsEditor field lifecycle: the four states a field row publishes through
 * `data-field-state`, driven by the real input, key and host-verdict paths.
 *
 * The state is what the inline error and the row attribute are rendered from, so
 * these assertions read the same signal a browser or a screen reader sees.
 */
import * as assert from 'assert';

import {
  detailsContainerFields,
  detailsSelectionChanged,
  detailsValueInput,
  handleDetailsEditorMessage,
  resetDetailsEditorState,
  setDetailsEditorHost,
  syncDetailsField,
} from '../../../webview/components/detailsEditor/detailsEditor';
import { installMarkup } from '../pageTestUtils';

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
    ...overrides,
  };
}

function host(overrides: Record<string, unknown> = {}): any {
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
    commitEdit: () => undefined,
    focusAdjacentParameter: () => undefined,
    ...overrides,
  };
}

/** The state the row publishes; accepts a field row or a container of field rows. */
function stateOf(element: Element): string | null {
  const rowElement = element.classList.contains('inspector-row')
    ? element
    : element.querySelector('.inspector-row');
  return rowElement === null ? null : rowElement.getAttribute('data-field-state');
}

suite('DetailsEditor field state', () => {
  test('a control starts clean, typing opens a draft and going back to the value closes it', () => {
    const dom = installMarkup('<body></body>');
    try {
      resetDetailsEditorState();
      setDetailsEditorHost(host());
      const container = detailsValueInput(row(), { type: 'Integer' });
      dom.document.body.appendChild(container);
      const input = container.querySelector('input')!;
      assert.strictEqual(stateOf(container), 'clean');

      input.value = '99';
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      assert.strictEqual(stateOf(container), 'draft', 'different text opens a draft');

      input.value = '63';
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      assert.strictEqual(stateOf(container), 'clean', 'the host value again closes the draft');
    } finally {
      // `detailsEdits` is module state shared by every suite in the host process.
      resetDetailsEditorState();
      dom.restore();
    }
  });

  test('a host refusal moves the draft to refused and the next edit leaves it', () => {
    const dom = installMarkup('<body></body>');
    try {
      resetDetailsEditorState();
      setDetailsEditorHost(host());
      const container = detailsValueInput(row(), { type: 'Integer' });
      dom.document.body.appendChild(container);
      const input = container.querySelector('input')!;
      input.value = 'x';
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));

      handleDetailsEditorMessage({ type: 'notice', message: 'Not an integer.', kind: 'warn', inline: true });
      assert.strictEqual(stateOf(container), 'refused');
      assert.strictEqual(container.querySelector('.details-value-error')!.textContent, '/* Not an integer. */');
      assert.strictEqual(input.getAttribute('aria-invalid'), 'true');

      input.value = '7';
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      assert.strictEqual(stateOf(container), 'draft', 'editing again leaves the refusal');
      assert.strictEqual(container.querySelector('.details-value-error')!.textContent, '');
      assert.strictEqual(input.hasAttribute('aria-invalid'), false);
    } finally {
      // `detailsEdits` is module state shared by every suite in the host process.
      resetDetailsEditorState();
      dom.restore();
    }
  });

  test('a valid host sync settles a refusal on the draft it is holding', () => {
    const dom = installMarkup('<body></body>');
    try {
      resetDetailsEditorState();
      setDetailsEditorHost(host());
      const container = detailsValueInput(row(), { type: 'Integer' });
      dom.document.body.appendChild(container);
      const input = container.querySelector('input')!;

      syncDetailsField('p1', 'value', 'x', 'Not an integer.');
      assert.strictEqual(stateOf(container), 'refused', 'a verdict lands even before the text moves');

      syncDetailsField('p1', 'value', 'x');
      assert.strictEqual(stateOf(container), 'draft', 'the refusal clears with the verdict, not the text');
      assert.strictEqual(input.hasAttribute('aria-invalid'), false);

      syncDetailsField('p1', 'value', '63');
      assert.strictEqual(stateOf(container), 'clean', 'the host value is clean again');
    } finally {
      // `detailsEdits` is module state shared by every suite in the host process.
      resetDetailsEditorState();
      dom.restore();
    }
  });

  test('a refusal survives the re-scan that rebuilds the control', () => {
    const dom = installMarkup('<body></body>');
    try {
      resetDetailsEditorState();
      setDetailsEditorHost(host());
      const first = detailsValueInput(row(), { type: 'Integer' }, 'x');
      dom.document.body.appendChild(first);
      handleDetailsEditorMessage({ type: 'notice', message: 'Not an integer.', kind: 'warn', inline: true });
      assert.strictEqual(stateOf(first), 'refused');

      // The page re-renders the same row and seeds the control from the shared draft.
      const again = detailsValueInput(row(), { type: 'Integer' }, 'x');
      dom.document.body.appendChild(again);
      assert.strictEqual(stateOf(again), 'refused');
      assert.strictEqual(again.querySelector('.details-value-error')!.textContent, '/* Not an integer. */');
      assert.strictEqual(again.querySelector('input')!.getAttribute('aria-invalid'), 'true');
    } finally {
      // `detailsEdits` is module state shared by every suite in the host process.
      resetDetailsEditorState();
      dom.restore();
    }
  });

  test('a refusal does not follow the panel to another row', () => {
    const dom = installMarkup('<body></body>');
    try {
      resetDetailsEditorState();
      setDetailsEditorHost(host());
      const first = detailsValueInput(row(), { type: 'Integer' }, 'x');
      dom.document.body.appendChild(first);
      handleDetailsEditorMessage({ type: 'notice', message: 'Not an integer.', kind: 'warn', inline: true });

      detailsSelectionChanged('p2');
      const other = detailsValueInput(row({ id: 'p2' }), { type: 'Integer' });
      dom.document.body.appendChild(other);
      assert.strictEqual(stateOf(other), 'clean');
      assert.strictEqual(other.querySelector('.details-value-error')!.textContent, '');
    } finally {
      // `detailsEdits` is module state shared by every suite in the host process.
      resetDetailsEditorState();
      dom.restore();
    }
  });

  test('a container field starts in the state its page draft implies', () => {
    const dom = installMarkup('<body></body>');
    try {
      resetDetailsEditorState();
      const container = row({
        id: 'c1',
        kind: 'container',
        label: 'Container',
        value: '',
        shortName: 'C',
        definitionRef: '/P/M/C',
      });
      setDetailsEditorHost(host({ getRow: (id: string) => (id === 'c1' ? container : undefined) }));
      const fields = detailsContainerFields(
        container,
        { shortName: 'C', definitionRef: '/P/M/C' },
        { shortName: 'Renamed' }
      );
      dom.document.body.appendChild(fields);
      const shortName = fields.querySelector('#details-short-name')!.closest('.inspector-row')!;
      const definitionRef = fields.querySelector('#details-definition-ref')!.closest('.inspector-row')!;
      assert.strictEqual(stateOf(shortName), 'draft', 'the page holds a draft for the short name');
      assert.strictEqual(stateOf(definitionRef), 'clean', 'an untouched field starts from the host value');
    } finally {
      // `detailsEdits` is module state shared by every suite in the host process.
      resetDetailsEditorState();
      dom.restore();
    }
  });
});
