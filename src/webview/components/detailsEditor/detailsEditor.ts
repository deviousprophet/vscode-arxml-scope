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
import type { DefinitionInfo } from '../../../core/index/definitions';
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

export interface DetailsEditorHost {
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
	commitEdit(message: { type: 'edit'; nodeId: string; value: string; field?: string }): void;
	focusAdjacentParameter(fromId: string, direction: string): string | undefined;
}

interface DetailsEdit {
	rowId: string;
	field: string;
	input: HTMLInputElement | HTMLSelectElement;
	error: HTMLSpanElement;
	pending: boolean;
	type?: string;
	/** The host-accepted value, restored by Escape. */
	original: string;
}

/** A local draft the shared editor model already holds for a container row. */
export interface DetailsContainerDraft {
	shortName?: string;
	definitionRef?: string;
}

interface PendingMove {
	dir: 'prev' | 'next';
	from: string;
}

interface PendingFieldFocus {
	rowId: string;
	field: string;
	dir: 'prev' | 'next';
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
let pendingMove: PendingMove | null = null;
let pendingFieldFocus: PendingFieldFocus | null = null;
let flashId: string | null = null;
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
	commitEdit: function () {},
	focusAdjacentParameter: function () { return undefined; }
};

export function setDetailsEditorHost(host: DetailsEditorHost): void {
	detailsEditorHost = host || detailsEditorHost;
}

export interface DetailsEditorHostBase {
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

/** The two container fields in Tab order. */
const detailsFieldOrder = ['shortName', 'definitionRef'];

/** The container field a Tab moves to, or undefined at either end of the pair. */
function detailsFieldSibling(field: string, dir: string): string | undefined {
	const at = detailsFieldOrder.indexOf(field);
	if (at < 0) {
		return undefined;
	}
	return dir === 'prev' ? detailsFieldOrder[at - 1] : detailsFieldOrder[at + 1];
}

function detailsRegisterKeydown(input: HTMLInputElement | HTMLSelectElement, edit: DetailsEdit): void {
	input.addEventListener('keydown', function (event) {
		detailsKeydown(edit, event);
	});
	input.addEventListener('input', function () {
		clearDetailsError(edit);
		detailsPreview(edit);
	});
	input.addEventListener('change', function () {
		clearDetailsError(edit);
		detailsPreview(edit);
	});
}

/** Feed the live Details value into the shared draft without committing a host write. */
function detailsPreview(edit: DetailsEdit): void {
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
	pendingMove = null;
	pendingFieldFocus = null;
	flashId = null;
}

/**
 * Stores one field's draft bindings and wires the shared key handling.
 *
 * The text itself is seeded by the caller from the shared draft; only the
 * host-accepted `original` and a refusal that is still open survive a rebuild.
 */
function detailsDraft(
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
		pending: previous?.pending ?? false,
		...(type === undefined ? {} : { type }),
		original: original
	};
	detailsEdits[field] = edit;
	restoreDetailsError(edit, previous);
	detailsRegisterKeydown(input, edit);
	return edit;
}

/** Carries a refusal that survived the re-scan onto the new control. */
function restoreDetailsError(edit: DetailsEdit, previous: DetailsEdit | null): void {
	if (previous === null || !previous.error || !previous.error.textContent) {
		return;
	}
	edit.error.textContent = previous.error.textContent;
	edit.input.setAttribute('aria-invalid', 'true');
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
	detailsDraft(row, 'value', input, error, original, type);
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
	detailsDraft(row, field, input, error, value);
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
	// The error follows the draft, so correcting the text clears it even when the
	// displayed characters did not change (a refusal, a re-scan, a redundant edit).
	syncDetailsError(edit, error);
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

function syncDetailsError(edit: DetailsEdit, error?: string): void {
	if (error !== undefined && error !== '') {
		setDetailsError(edit, error);
	} else {
		clearDetailsError(edit);
	}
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
	if (!edit || edit.pending) {
		return;
	}
	edit.input.value = edit.original;
	clearDetailsError(edit);
	detailsPreview(edit);
	edit.input.focus();
}

function flashRow(nodeId: string | undefined): void {
	const item = nodeId === undefined ? undefined : detailsEditorHost.renderedItem(nodeId);
	if (!item) {
		return;
	}
	item.classList.add('flash');
	setTimeout(() => item.classList.remove('flash'), 1000);
}

function beginAdjacentDetailsEdit(move: PendingMove): void {
	const id = detailsEditorHost.focusAdjacentParameter(move.from, move.dir);
	if (id) {
		beginDetailsEdit(id);
	}
}

function beginFieldDetailsEdit(focus: PendingFieldFocus): void {
	const next = detailsFieldSibling(focus.field, focus.dir);
	if (!next) {
		return;
	}
	const row = detailsFocusRow(focus.rowId);
	if (!detailsContainerHasField(row, next)) {
		return;
	}
	beginDetailsEdit(row.id, next);
}

function detailsFocusRow(fromId: string): DetailsRowFields | undefined {
	// A committed rename renumbers the row, so the row the field was left from may be
	// gone; the host keeps the renamed container selected under its new id.
	const selectedId = detailsEditorHost.getSelectedId();
	const rowId = detailsEditorHost.getRow(fromId) ? fromId : selectedId;
	return rowId === undefined ? undefined : detailsEditorHost.getRow(rowId);
}

function detailsContainerHasField(row: DetailsRowFields | undefined, field: string): row is DetailsRowFields {
	if (!row || row.kind !== 'container') {
		return false;
	}
	return field === 'shortName' ? !!row.shortName : !!row.definitionRef;
}

/**
 * The page's protocol handler for the Details editor. A re-scan clears every
 * draft (the row may have moved or been removed); a pending move/focus runs
 * after the new row store has painted.
 */
export function handleDetailsEditorMessage(message: EditorProviderToWebview): void {
	if (!message) {
		return;
	}
	if (message.type === 'document') {
		applyDetailsDocumentMessage();
	} else if (message.type === 'notice') {
		applyDetailsNotice(message);
	}
}

interface PendingDetailsRun {
	flash: string | null;
	move: PendingMove | null;
	focus: PendingFieldFocus | null;
}

function takePendingDetailsRun(): PendingDetailsRun {
	const flash = flashId;
	const move = pendingMove;
	const focus = pendingFieldFocus;
	flashId = null;
	pendingMove = null;
	pendingFieldFocus = null;
	return { flash: flash, move: move, focus: focus };
}

function applyDetailsDocumentMessage(): void {
	const pending = takePendingDetailsRun();
	const flash = pending.flash;
	if (flash) {
		// A renamed container has a new id, so the row to flash follows the selection.
		setTimeout(() => flashRow(detailsEditorHost.getRow(flash) ? flash : detailsEditorHost.getSelectedId()), 0);
	}
	const move = pending.move;
	if (move) {
		setTimeout(() => beginAdjacentDetailsEdit(move), 0);
	}
	const focus = pending.focus;
	if (focus) {
		setTimeout(() => beginFieldDetailsEdit(focus), 0);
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
	return pendingDetailsEdit() ?? focusedDetailsEdit() ?? firstDetailsEdit();
}

function focusedDetailsEdit(): DetailsEdit | undefined {
	return Object.values(detailsEdits).find((edit) => document.activeElement === edit.input);
}

function firstDetailsEdit(): DetailsEdit | undefined {
	return Object.values(detailsEdits)[0];
}

function pendingDetailsEdit(): DetailsEdit | undefined {
	for (const field of Object.keys(detailsEdits)) {
		const edit = detailsEdits[field];
		if (edit && edit.pending) {
			return edit;
		}
	}
	return undefined;
}

function rejectDetailsEdit(edit: DetailsEdit, messageText: string): void {
	edit.pending = false;
	pendingMove = null;
	pendingFieldFocus = null;
	flashId = null;
	const reason = typeof messageText === 'string' && messageText !== '' ? messageText : 'The value was refused.';
	setDetailsError(edit, reason);
	edit.input.focus();
}

/**
 * Clear the old row's DOM bindings when the selection moves. The text itself
 * lives in the page's shared draft and comes back when the row is selected again.
 */
export { detailsSelectionChanged };
