/**
 * Details field editor: the value/name/definition controls of the Details panel.
 *
 * The component owns the controls, their inline refusal text and the
 * Enter/Escape/Tab behaviour. The composition root owns the shared draft and the
 * selection: every keystroke is reported through `host.previewEdit` and Ctrl+S is
 * the only commit.
 */
import './detailsEditor.css';
import { inspectorElement } from '../../render/dom';
import type { EditorProviderToWebview } from '../../../webviewProtocol';
import type { DefinitionInfo } from '../../../core/index/indexModel';
import { assertNever, dispatch, type Machine } from '../../../core/stateMachine';
import { getSidebarState, showSidebarSection, showSidebarTab } from '../sidebar/sidebar';

/**
 * True when `data` contains only characters the details control may accept for
 * this type. This blocks obviously wrong characters at insertion time without
 * rewriting text the user already typed; full grammar validation still happens
 * on commit in the host.
 */
export function detailsInputAllowed(type: string, data: string): boolean {
	if (!data) {
		return true;
	}
	if (type === 'Integer') {
		return !/[^0-9a-fA-FxXbB+-]/.test(data);
	}
	if (type === 'Float') {
		return !/[^0-9eE+\-.]/.test(data);
	}
	return true;
}

interface DetailsEditorHost {
	getRow(id: string): any;
	getSelectedId(): string | undefined;
	isDetailsTab(): boolean;
	showSidebar?(): void;
	showTab(name: string): void;
	showSection(id: string): void;
	renderedItem(id: string): any;
	selectItem(item: any): void;
	setSelection(id: string): void;
	postSelect(id: string): void;
	focusRow(id: string): boolean;
	updateInspector(): void;
	/** Route a live Details value into the shared local draft. */
	previewEdit?(message: { type: 'edit'; nodeId: string; value: string; field?: string }): void;
	/**
	 * Deliberately never called from this module. Details edits reach the document
	 * through `previewEdit` into the page's shared draft, and the editor page writes
	 * it on Ctrl+S (editor-lifecycle.md rule 7); Enter must not commit. This member is
	 * the seam the webview tests spy on to prove that, so removing it as "unused"
	 * deletes the guard rather than the dead code.
	 */
	commitEdit(message: { type: 'edit'; nodeId: string; value: string; field?: string }): void;
}

interface DetailsEdit {
	rowId: string;
	field: string;
	input: HTMLInputElement | HTMLSelectElement;
	error: HTMLSpanElement;
	/** The field row the state attribute is published on. */
	row: HTMLElement;
	lifecycle: DetailsFieldLifecycle;
	type?: string;
	/** The host-accepted value, restored by Escape. */
	original: string;
}

/**
 * The host lifecycle of one field.
 *
 * The state is the single source of truth for "does this value differ from the
 * host's" and "was the last write refused"; the refusal reason rides with the
 * state that owns it, so a reason cannot exist without `refused`. The inline
 * error text and the row's `data-field-state` attribute are both rendered from it.
 */
type DetailsFieldLifecycle =
	| { readonly state: DetailsFieldCleanState }
	| { readonly state: 'refused'; readonly reason: string };

type DetailsFieldCleanState = 'clean' | 'draft';

type DetailsFieldState = DetailsFieldLifecycle['state'];

type DetailsFieldEvent = 'edit' | 'refuse' | 'discard';

/**
 * clean ──edit──▶ draft
 *   ▲                │
 *   └────discard─────┘
 *
 * `discard` also covers "the text is back at the host value", and `refuse` is
 * legal from either state: the host can refuse a value it re-scanned in before
 * the user typed anything.
 *
 * There is deliberately no `pending`. Details edits reach the document through
 * `host.previewEdit` into the shared draft and are written by the editor page's
 * Ctrl+S; this panel never owns an in-flight write. The old `DetailsEdit.pending`
 * flag had no producer that set it true, so a `pending` state would be a state
 * the app can never enter.
 */
const detailsFieldMachine: Machine<DetailsFieldState, DetailsFieldEvent> = {
	initial: 'clean',
	states: ['clean', 'draft', 'refused'],
	transitions: {
		clean: { edit: 'draft', refuse: 'refused', discard: 'clean' },
		draft: { edit: 'draft', refuse: 'refused', discard: 'clean' },
		refused: { edit: 'draft', refuse: 'refused', discard: 'clean' },
	},
};

/** A local draft the shared editor model already holds for a container row. */
interface DetailsContainerDraft {
	shortName?: string;
	definitionRef?: string;
}

/** The fields the container edit target reads. */
interface DetailsRowFields {
	id: string;
	kind?: string;
	shortName?: string;
	definitionRef?: string;
}

/** The key event the inline controls forward. */
interface DetailsKeyEvent {
	key?: string;
	shiftKey?: boolean;
	preventDefault(): void;
	stopPropagation(): void;
}

type DetailsNotice = Extract<EditorProviderToWebview, { type: 'notice' }>;

let detailsEdits: Record<string, DetailsEdit> = {};
let detailsEditorHost: DetailsEditorHost = {
	getRow: function () { return undefined; },
	getSelectedId: function () { return undefined; },
	isDetailsTab: function () { return true; },
	showSidebar: function () {},
	showTab: function () {},
	showSection: function () {},
	renderedItem: function () { return undefined; },
	selectItem: function () {},
	setSelection: function () {},
	postSelect: function () {},
	focusRow: function () { return false; },
	updateInspector: function () {},
	previewEdit: function () {},
	commitEdit: function () {}
};

export function setDetailsEditorHost(host: DetailsEditorHost): void {
	detailsEditorHost = host || detailsEditorHost;
}

interface DetailsEditorHostBase {
	getRow(id: string): any;
	getSelectedId(): string | undefined;
	isDetailsTab(): boolean;
	showSidebar(): void;
	showTab(name: string): void;
	showSection(id: string): void;
}

/** The selection/tab callbacks every editor page shares. */
export function detailsEditorHostBase(
	getRow: (id: string) => any,
	selectedId: () => string | undefined,
	showSidebar: () => void
): DetailsEditorHostBase {
	return {
		getRow,
		getSelectedId: selectedId,
		isDetailsTab: function () {
			return getSidebarState().tab === 'details';
		},
		showSidebar,
		showTab: showSidebarTab,
		showSection: showSidebarSection
	};
}

function clearDetailsError(edit: DetailsEdit | null): void {
	if (!edit) {
		return;
	}
	edit.input.removeAttribute('aria-invalid');
	if (edit.error) {
		edit.error.textContent = '';
	}
}

function setDetailsError(edit: DetailsEdit | null, reason: string): void {
	if (!edit) {
		return;
	}
	edit.input.setAttribute('aria-invalid', 'true');
	if (!edit.error) {
		edit.error = document.createElement('span');
		edit.error.className = 'details-value-error';
		edit.error.setAttribute('role', 'status');
		edit.error.setAttribute('aria-live', 'polite');
		edit.input.after(edit.error);
	}
	edit.error.textContent = '/* ' + reason + ' */';
}

/**
 * Take one event through the table, then re-render everything the state owns.
 * An event the table does not accept leaves the field exactly where it is; the
 * caller keeps its own effects (preview, focus) either way.
 */
function applyTransition(edit: DetailsEdit, event: DetailsFieldEvent, reason?: string): void {
	const next = dispatch(detailsFieldMachine, edit.lifecycle.state, event);
	if (!next.ok) {
		return;
	}
	// Only `refused` carries a reason, and only the host can supply one.
	if (next.state === 'refused') {
		if (reason === undefined) {
			return;
		}
		edit.lifecycle = { state: 'refused', reason: reason };
	} else {
		edit.lifecycle = { state: next.state };
	}
	renderDetailsFieldState(edit);
}

/** The host refused the displayed value; the reason now rides with the state. */
function refuseDetailsField(edit: DetailsEdit, reason: string): void {
	applyTransition(edit, 'refuse', reason);
}

/** The event the control's text implies: back at the host value, or away from it. */
function detailsTextEvent(edit: DetailsEdit, value: string): DetailsFieldEvent {
	return value === edit.original ? 'discard' : 'edit';
}

/**
 * Publish the state on the field row and redraw the signals it owns. The inline
 * reason, the `aria-invalid` flag and `data-field-state` all come from here, so
 * they cannot drift apart.
 */
function renderDetailsFieldState(edit: DetailsEdit): void {
	const lifecycle = edit.lifecycle;
	edit.row.setAttribute('data-field-state', lifecycle.state);
	switch (lifecycle.state) {
		case 'refused':
			setDetailsError(edit, lifecycle.reason);
			break;
		case 'clean':
		case 'draft':
			clearDetailsError(edit);
			break;
		default:
			// A new state must decide what it renders before this compiles.
			assertNever(lifecycle);
	}
}

function detailsSelectionChanged(rowId: string | undefined): void {
	for (const field of Object.keys(detailsEdits)) {
		if (detailsEdits[field].rowId !== rowId) {
			detailsEdits = {};
			return;
		}
	}
}

function detailsFieldId(field: string): string {
	if (field === 'shortName') {
		return 'details-short-name';
	}
	if (field === 'definitionRef') {
		return 'details-definition-ref';
	}
	return 'details-value';
}

function detailsStoredEdit(row: any, field: string): DetailsEdit | null {
	const previous = detailsEdits[field];
	return previous && previous.rowId === row.id ? previous : null;
}

function detailsErrorSpan(): HTMLSpanElement {
	const error = document.createElement('span');
	error.className = 'details-value-error';
	error.setAttribute('role', 'status');
	error.setAttribute('aria-live', 'polite');
	return error;
}

function detailsRegisterKeydown(input: HTMLInputElement | HTMLSelectElement, edit: DetailsEdit): void {
	input.addEventListener('keydown', function (event) {
		detailsKeydown(edit, event);
	});
	input.addEventListener('input', function () {
		detailsPreview(edit);
	});
	input.addEventListener('change', function () {
		detailsPreview(edit);
	});
}

/** Feed the live Details value into the shared draft without committing a host write. */
function detailsPreview(edit: DetailsEdit): void {
	applyTransition(edit, detailsTextEvent(edit, edit.input.value));
	detailsEditorHost.previewEdit?.({
		type: 'edit',
		nodeId: edit.rowId,
		...(edit.field === 'value' ? {} : { field: edit.field }),
		value: edit.input.value
	});
}

function detailsKeydown(edit: DetailsEdit, event: DetailsKeyEvent): void {
	if (event.key === 'Enter') {
		// Enter no longer commits: Details is the same draft as the editor and Ctrl+S
		// is the only save command.
		event.preventDefault();
		event.stopPropagation();
	} else if (event.key === 'Escape') {
		detailsCancelKey(edit, event);
	}
}

function detailsCancelKey(edit: DetailsEdit, event: DetailsKeyEvent): void {
	event.preventDefault();
	event.stopPropagation();
	cancelDetailsEdit(edit.field);
}

/** A page reload starts from a clean draft state. */
export function resetDetailsEditorState(): void {
	detailsEdits = {};
}

/**
 * Stores one field's draft bindings and wires the shared key handling.
 *
 * The text itself is seeded by the caller from the shared draft; the state is
 * rebuilt from the host value, the displayed text and a refusal that is still
 * open.
 */
function detailsDraft(
	rowElement: HTMLElement,
	row: { id: string },
	field: string,
	input: HTMLInputElement | HTMLSelectElement,
	error: HTMLSpanElement,
	original: string,
	type?: string
): DetailsEdit {
	const previous = detailsStoredEdit(row, field);
	const edit: DetailsEdit = {
		rowId: row.id,
		field: field,
		input: input,
		error: error,
		row: rowElement,
		lifecycle: restoredDetailsLifecycle(previous, input.value, original),
		...(type === undefined ? {} : { type }),
		original: original
	};
	detailsEdits[field] = edit;
	renderDetailsFieldState(edit);
	detailsRegisterKeydown(input, edit);
	return edit;
}

/**
 * The state a rebuilt control starts in.
 *
 * A refusal that survived the re-scan is still the host's verdict on the draft, so
 * it comes back with its reason; otherwise the displayed text decides between a
 * clean field and an open draft.
 */
function restoredDetailsLifecycle(
	previous: DetailsEdit | null,
	value: string,
	original: string
): DetailsFieldLifecycle {
	if (previous !== null && previous.lifecycle.state === 'refused') {
		return { state: 'refused', reason: previous.lifecycle.reason };
	}
	return { state: value === original ? 'clean' : 'draft' };
}

/** The details value control for one parameter row (input or select). */
export function detailsValueInput(row: any, data: any, draft?: string): HTMLDivElement {
	const rowElement = document.createElement('div');
	rowElement.className = 'inspector-row';
	rowElement.appendChild(inspectorElement('span', 'inspector-key', 'Value'));
	const type = detailsValueType(row, data);
	const control = detailsValueControl(type, row, data);
	const input: HTMLInputElement | HTMLSelectElement =
		control === 'text' ? document.createElement('input') : document.createElement('select');
	detailsValueAttributes(input, row, data, type, control);
	const original = detailsValueOriginal(row.value, control === 'boolean');
	const current = detailsValueDraft(original, draft, control);
	applyValueControl(input, control, data, current, type);
	input.value = current;
	const error = detailsErrorSpan();
	rowElement.appendChild(input);
	rowElement.appendChild(error);
	detailsDraft(rowElement, row, 'value', input, error, original, type);
	input.addEventListener('beforeinput', function (event) {
		// The project's DOM lib types `beforeinput` as a plain Event; the browser
		// passes an InputEvent whose `data` is the inserted text.
		const data = event instanceof InputEvent ? event.data : undefined;
		if (data && !detailsInputAllowed(type, data)) {
			event.preventDefault();
		}
	});
	return rowElement;
}

type ValueControl = 'text' | 'boolean' | 'enum';

function applyValueControl(
	input: HTMLInputElement | HTMLSelectElement,
	control: ValueControl,
	data: { definition?: DefinitionInfo },
	current: string,
	type: string
): void {
	if (control === 'boolean') {
		appendBooleanOptions(input as HTMLSelectElement);
		return;
	}
	if (control === 'enum') {
		appendEnumOptions(input as HTMLSelectElement, enumLiterals(data) ?? [], current);
		return;
	}
	applyValueInputMode(input as HTMLInputElement, type);
}

function detailsValueControl(
	type: string,
	row: { value?: string },
	data: { definition?: DefinitionInfo }
): ValueControl {
	if (isBooleanValueInput(type, row.value)) {
		return 'boolean';
	}
	return enumLiterals(data) === undefined ? 'text' : 'enum';
}

function enumLiterals(data: { definition?: DefinitionInfo }): readonly string[] | undefined {
	const definition = data.definition;
	if (definition === undefined || !isEnumerationDefinition(definition)) {
		return undefined;
	}
	return nonEmptyLiterals(definition.literals);
}

function nonEmptyLiterals(literals: readonly string[] | undefined): readonly string[] | undefined {
	return literals !== undefined && literals.length > 0 ? literals : undefined;
}

function isEnumerationDefinition(definition: DefinitionInfo): boolean {
	return definition.kind === 'ECUC-ENUMERATION-PARAM-DEF' || definition.type === 'Enumeration';
}

/** A Boolean or enum select can only show a real option; text shows the draft as typed. */
function detailsValueDraft(original: string, draft: string | undefined, control: ValueControl): string {
	if (draft === undefined) {
		return original;
	}
	if (control === 'text' || control === 'enum') {
		return draft;
	}
	return booleanDraft(original, draft);
}

function booleanDraft(original: string, draft: string): string {
	return /^(true|false)$/i.test(draft) ? booleanText(draft) : original;
}

function isBooleanValueInput(type: string, value: string | undefined): boolean {
	return type === 'Boolean' && /^(true|false)$/i.test(String(value ?? ''));
}

function detailsValueType(row: { parameterType?: string }, data: { type?: string }): string {
	return row.parameterType || data.type || '';
}

function detailsValueAttributes(
	input: HTMLInputElement | HTMLSelectElement,
	row: { id: string; valueKind?: string; label?: string },
	data: { label?: string },
	type: string,
	control: ValueControl
): void {
	input.id = 'details-value';
	input.className = 'details-value';
	input.setAttribute('data-node-id', row.id);
	input.setAttribute('data-field', 'value');
	input.setAttribute('data-value-type', detailsValueTypeName(type, row));
	input.setAttribute('aria-label', 'Value of ' + detailsValueLabel(row, data));
	if (control === 'enum') {
		input.setAttribute('data-value-mode', 'enum');
	}
}

function detailsValueTypeName(type: string, row: { valueKind?: string }): string {
	return type || row.valueKind || '';
}

function detailsValueLabel(row: { label?: string }, data: { label?: string }): string {
	return row.label || data.label || 'parameter';
}

function detailsValueOriginal(value: string | undefined, boolean: boolean): string {
	const text = value ?? '';
	return boolean ? booleanText(String(text)) : text;
}

function booleanText(text: string): string {
	return text.toLowerCase() === 'false' ? 'false' : 'true';
}

function appendBooleanOptions(input: HTMLSelectElement): void {
	for (const option of ['true', 'false']) {
		appendOption(input, option, option);
	}
}

function appendEnumOptions(input: HTMLSelectElement, literals: readonly string[], current: string): void {
	appendOption(input, '', '—');
	const known = new Set(['']);
	for (const literal of new Set(literals)) {
		known.add(literal);
		appendOption(input, literal, literal);
	}
	appendUnknownEnumOption(input, current, known);
}

function appendUnknownEnumOption(input: HTMLSelectElement, current: string, known: ReadonlySet<string>): void {
	if (current !== '' && !known.has(current)) {
		appendOption(input, current, `${current} (not in definition)`, true);
	}
}

function appendOption(
	select: HTMLSelectElement,
	value: string,
	text: string,
	unknown = false
): void {
	if (unknown) {
		removeUnknownEnumOption(select);
	}
	const option = document.createElement('option');
	option.value = value;
	option.textContent = text;
	if (unknown) {
		option.dataset.unknown = 'true';
	}
	select.appendChild(option);
}

function removeUnknownEnumOption(select: HTMLSelectElement): void {
	for (const option of [...select.options]) {
		if (option.dataset.unknown === 'true') {
			option.remove();
		}
	}
}

function applyValueInputMode(input: HTMLInputElement, type: string): void {
	input.type = 'text';
	input.spellcheck = false;
	input.inputMode = type === 'Integer' ? 'numeric' : type === 'Float' ? 'decimal' : 'text';
}

function detailsFieldInput(
	row: { id: string; label?: string },
	field: string,
	label: string,
	value: string,
	draft?: string
): HTMLDivElement {
	const rowElement = document.createElement('div');
	rowElement.className = 'inspector-row';
	rowElement.appendChild(inspectorElement('span', 'inspector-key', label));
	const input = document.createElement('input');
	input.id = detailsFieldId(field);
	input.className = 'details-value';
	input.type = 'text';
	input.spellcheck = false;
	input.setAttribute('data-node-id', row.id);
	input.setAttribute('data-field', field);
	input.setAttribute('aria-label', label + ' of ' + (row.label || 'container'));
	input.value = draft ?? value;
	const error = detailsErrorSpan();
	rowElement.appendChild(input);
	rowElement.appendChild(error);
	detailsDraft(rowElement, row, field, input, error, value);
	return rowElement;
}

export function detailsContainerFields(row: any, data: any, draft?: DetailsContainerDraft): HTMLDivElement {
	const fields = document.createElement('div');
	fields.className = 'inspector-fields';
	// An absent element has no text range to write; showing an editor for it would offer
	// an edit the host must refuse (adding an element is out of scope).
	appendContainerField(fields, row, 'shortName', 'Short name', data.shortName, draft?.shortName);
	appendContainerField(fields, row, 'definitionRef', 'Definition', data.definitionRef, draft?.definitionRef);
	return fields;
}

function appendContainerField(
	fields: HTMLDivElement,
	row: any,
	field: string,
	label: string,
	value: string | undefined,
	draft: string | undefined
): void {
	if (!value) {
		return;
	}
	fields.appendChild(detailsFieldInput(row, field, label, value, draft));
}

function focusDetailsInput(): boolean {
	const input: any = document.getElementById('details-value');
	if (!input) {
		return false;
	}
	input.focus();
	if (typeof input.select === 'function') {
		input.select();
	}
	return true;
}

function focusDetailsField(field: string): boolean {
	const input: any = document.getElementById(detailsFieldId(field));
	if (!input) {
		return false;
	}
	input.focus();
	if (typeof input.select === 'function') {
		input.select();
	}
	return true;
}

function detailsFirstField(row: any): string | undefined {
	if (row.kind === 'container') {
		return detailsFirstContainerField(row);
	}
	return row.kind === 'parameter' ? 'value' : undefined;
}

function detailsFirstContainerField(row: DetailsRowFields): string | undefined {
	if (row.shortName) {
		return 'shortName';
	}
	return row.definitionRef ? 'definitionRef' : undefined;
}

/** Update one Details input from the editor's shared draft, preserving its caret. */
export function syncDetailsField(nodeId: string, field: string, value: string, error?: string): void {
	const edit = matchingEdit(nodeId, field);
	if (edit === undefined) {
		return;
	}
	// The verdict follows the draft, so correcting the text clears the refusal even
	// when the displayed characters did not change (a re-scan, a redundant edit).
	if (error !== undefined && error !== '') {
		refuseDetailsField(edit, error);
	} else {
		applyTransition(edit, detailsTextEvent(edit, value));
	}
	// A Boolean select has no option for an invalid draft; keep its last real
	// option and let the inline error carry the invalid text. An enum select keeps
	// an unknown value visible as its own option.
	if (!acceptsDetailsValue(edit.input, value)) {
		return;
	}
	if (edit.input.value === value) {
		return;
	}
	writeDetailsValue(edit.input, value);
}

function acceptsDetailsValue(input: HTMLInputElement | HTMLSelectElement, value: string): boolean {
	return !selectRejectsValue(input, value) || addUnknownEnumOption(input, value);
}

function addUnknownEnumOption(input: HTMLInputElement | HTMLSelectElement, value: string): boolean {
	if (!(input instanceof HTMLSelectElement) || input.dataset.valueMode !== 'enum') {
		return false;
	}
	appendOption(input, value, `${value} (not in definition)`, true);
	return true;
}

function matchingEdit(nodeId: string, field: string): DetailsEdit | undefined {
	const edit = detailsEdits[field];
	if (edit === undefined) {
		return undefined;
	}
	return edit.rowId === nodeId ? edit : undefined;
}

function selectRejectsValue(input: HTMLInputElement | HTMLSelectElement, value: string): boolean {
	if (!(input instanceof HTMLSelectElement)) {
		return false;
	}
	return !selectHasOption(input, value);
}

function selectHasOption(select: HTMLSelectElement, value: string): boolean {
	return [...select.options].some((option) => option.value === value);
}

interface CaretSnapshot {
	focused: boolean;
	start: number;
	end: number;
	atEnd: boolean;
}

function writeDetailsValue(input: HTMLInputElement | HTMLSelectElement, value: string): void {
	const caret = caretSnapshot(input);
	input.value = value;
	if (caret === undefined || !caret.focused) {
		return;
	}
	restoreCaret(input, value, caret);
}

function caretSnapshot(input: HTMLInputElement | HTMLSelectElement): CaretSnapshot | undefined {
	if (!(input instanceof HTMLInputElement)) {
		return undefined;
	}
	const start = input.selectionStart;
	if (start === null) {
		return undefined;
	}
	const end = selectedEnd(input, start);
	return {
		focused: document.activeElement === input,
		start,
		end,
		atEnd: start === input.value.length && end === start
	};
}

function selectedEnd(input: HTMLInputElement, start: number): number {
	const end = input.selectionEnd;
	return end === null ? start : end;
}

function restoreCaret(input: HTMLInputElement | HTMLSelectElement, value: string, caret: CaretSnapshot): void {
	if (!(input instanceof HTMLInputElement)) {
		return;
	}
	// A caret at the end of the old text follows the draft's end, so a local undo
	// clamps it and a local redo restores the caret the undone edits ended at.
	const position = caret.atEnd ? value.length : Math.min(caret.start, value.length);
	const tail = caret.atEnd ? value.length : Math.min(caret.end, value.length);
	input.setSelectionRange(position, tail);
}

/** Open the first field of a row (or one named field) in the Details panel. */
export function beginDetailsEdit(rowId: string, field?: string): boolean {
	const row = detailsEditorHost.getRow(rowId);
	if (!row) {
		return false;
	}
	const target = detailsEditTarget(row, field);
	if (!target) {
		return false;
	}
	detailsRevealEditor();
	detailsSelectRow(rowId);
	return focusDetailsField(target);
}

function detailsEditTarget(row: DetailsRowFields, field?: string): string | undefined {
	return field || detailsFirstField(row);
}

function detailsRevealEditor(): void {
	detailsEditorHost.showSidebar?.();
	if (!detailsEditorHost.isDetailsTab()) {
		// An edit always happens in the Details panel; the Conditions tab must not
		// silently swallow it.
		detailsEditorHost.showTab('details');
	}
	// The Details section may be collapsed; reveal it before focus.
	detailsEditorHost.showSection('sb-details');
}

function detailsSelectRow(rowId: string): void {
	if (detailsEditorHost.getSelectedId() === rowId) {
		detailsEditorHost.updateInspector();
		return;
	}
	detailsSelectUnselectedRow(rowId);
}

function detailsSelectUnselectedRow(rowId: string): void {
	const item = detailsEditorHost.renderedItem(rowId);
	if (item) {
		detailsEditorHost.selectItem(item);
		return;
	}
	detailsEditorHost.setSelection(rowId);
	detailsEditorHost.postSelect(rowId);
	detailsEditorHost.focusRow(rowId);
}

function cancelDetailsEdit(field: string): void {
	const edit = detailsEdits[field];
	if (!edit) {
		return;
	}
	edit.input.value = edit.original;
	detailsPreview(edit);
	edit.input.focus();
}

/**
 * The page's protocol handler for the Details editor. A re-scan rebuilds every
 * draft from the shared one, and an open refusal is carried onto the new control.
 */
export function handleDetailsEditorMessage(message: EditorProviderToWebview): void {
	if (!message) {
		return;
	}
	if (message.type === 'notice') {
		applyDetailsNotice(message);
	}
}

function applyDetailsNotice(message: DetailsNotice): void {
	if (message.kind !== 'warn') {
		return;
	}
	const edit = noticeTargetEdit();
	if (!edit) {
		return;
	}
	rejectDetailsEdit(edit, message.message);
}

function noticeTargetEdit(): DetailsEdit | undefined {
	return focusedDetailsEdit() ?? firstDetailsEdit();
}

function focusedDetailsEdit(): DetailsEdit | undefined {
	return Object.values(detailsEdits).find((edit) => document.activeElement === edit.input);
}

function firstDetailsEdit(): DetailsEdit | undefined {
	return Object.values(detailsEdits)[0];
}

/** The host refused the field's draft: the state carries the reason and the focus. */
function rejectDetailsEdit(edit: DetailsEdit, messageText: string): void {
	const reason = typeof messageText === 'string' && messageText !== '' ? messageText : 'The value was refused.';
	refuseDetailsField(edit, reason);
	edit.input.focus();
}

/**
 * Clear the old row's DOM bindings when the selection moves. The text itself
 * lives in the page's shared draft and comes back when the row is selected again.
 */
export { detailsSelectionChanged };
