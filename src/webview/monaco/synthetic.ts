/**
 * Synthetic ECUC document builder.
 *
 * The Monaco editor is a text editor, but the ECUC surface is a row document.
 * This module is the single adapter between the two: it serializes the existing
 * `EcucRow` display model into one text line per display row and keeps the line
 * map the editor needs for selection, folding, search and field edits.
 */
import type { EcucRow } from '../../core/ecuc/renderRows';
import type { EditorDocumentHeader } from '../../webviewProtocol';
import { diffCellValue, type DiffCell, type DiffDocument, type DiffRow } from '../../core/diff/diffModel';
import { createFlattenStream, type FlatRow } from '../render/treeQuery';

export type SyntheticLineKind =
	| 'header'
	| 'blank'
	| 'module-gap'
	| 'annotation'
	| 'brace'
	| 'module'
	| 'container'
	| 'parameter'
	| 'reference'
	| 'diff';

export type EditableField = 'value' | 'shortName' | 'definitionRef';

export interface FieldSpan {
	field: EditableField;
	nodeId: string;
	/** 1-based inclusive column. */
	startColumn: number;
	/** 1-based exclusive column. */
	endColumn: number;
	text: string;
}

/** One rendered field the Rust search engine reports offsets into. */
export interface SearchSpan {
	field: 'label' | 'value' | 'meta';
	/** Index into the row's meta parts, for `meta` spans. */
	part?: number;
	/** 1-based inclusive column. */
	startColumn: number;
	/** 1-based exclusive column. */
	endColumn: number;
}

export interface SyntheticLine {
	/** 1-based model line. */
	line: number;
	rowId?: string;
	kind: SyntheticLineKind;
	/** The exact text of the line, without the line break. */
	text: string;
	fieldSpans: FieldSpan[];
	searchSpans: SearchSpan[];
}

/** The column fields of a Monaco selection that decide editability. */
export interface SelectionColumns {
	startLineNumber: number;
	startColumn: number;
	endLineNumber: number;
	endColumn: number;
}

/**
 * True when a selection sits wholly inside one editable field on one line.
 * `FieldSpan.endColumn` is exclusive, so a caret just after the last editable
 * character (and a selection ending there) is still editable; the closing quote
 * and surrounding syntax are not.
 */
export function selectionInsideField(line: SyntheticLine | undefined, selection: SelectionColumns): boolean {
	if (line === undefined || selection.startLineNumber !== selection.endLineNumber) {
		return false;
	}
	return line.fieldSpans.some(
		(span) => selection.startColumn >= span.startColumn && selection.endColumn <= span.endColumn
	);
}

export interface FoldingRange {
	startLine: number;
	endLine: number;
}

export interface SyntheticDocument {
	text: string;
	lines: SyntheticLine[];
	/** Node row id -> 1-based model line. Comments/braces are not node rows. */
	rowLine: Map<string, number>;
	foldingRanges: FoldingRange[];
}

interface LineBuilder {
	line: number;
	parts: string[];
	length: number;
	spans: FieldSpan[];
	searchSpans: SearchSpan[];
	lineKind: SyntheticLineKind;
	rowId?: string;
}

function indent(level: number): string {
	return '    '.repeat(Math.max(0, level - 1));
}

/** A synthetic row is one model line; show embedded newlines as a literal `\n`. */
export function escapeNewlines(text: string): string {
	return text.replace(/\r\n|\r|\n/g, '\\n');
}

function startLine(kind: SyntheticLineKind, rowId?: string): LineBuilder {
	return { line: 0, parts: [], length: 0, spans: [], searchSpans: [], lineKind: kind, rowId };
}

function append(builder: LineBuilder, text: string): void {
	builder.parts.push(text);
	builder.length += text.length;
}

/** Append one rendered field and remember where the engine's offsets land. */
function appendSearch(
	builder: LineBuilder,
	text: string,
	field: SearchSpan['field'],
	part?: number
): void {
	const start = builder.length + 1;
	append(builder, text);
	builder.searchSpans.push({
		field,
		...(part !== undefined ? { part } : {}),
		startColumn: start,
		endColumn: builder.length + 1
	});
}

function appendField(
	builder: LineBuilder,
	text: string,
	field: EditableField,
	nodeId: string
): void {
	const start = builder.length + 1;
	append(builder, text);
	const end = builder.length + 1;
	builder.spans.push({ field, nodeId, startColumn: start, endColumn: end, text });
}

function metaParts(row: EcucRow): string[] {
	return row.meta.filter((part) => part.cls !== 'annotation').map((part) => part.text);
}

/** The value text shown and edited in the synthetic line. */
function displayValue(row: EcucRow): string | undefined {
	if (row.kind === 'parameter') {
		return shownOrFallback(row.shownValue, row.value);
	}
	if (row.kind === 'reference') {
		return shownOrFallback(row.shownValue, row.target);
	}
	return undefined;
}

function shownOrFallback(shown: string | undefined, fallback: string | undefined): string | undefined {
	return shown !== undefined ? shown : fallback;
}

/** True when a parameter renders its raw value inside syntax quotes. */
function quotedParameterValue(row: EcucRow): boolean {
	if (row.kind !== 'parameter') {
		return false;
	}
	if (row.valueKind !== undefined) {
		return row.valueKind === 'textual';
	}
	// A hand-built row may omit the kind; the quoted display is then the only hint.
	return hasQuotedDisplay(firstText(row.shownValue, row.value));
}

function firstText(shown: string | undefined, value: string | undefined): string {
	return shown ?? value ?? '';
}

function hasQuotedDisplay(shown: string): boolean {
	if (shown.length < 2) {
		return false;
	}
	return shown.startsWith('"') && shown.endsWith('"');
}

/** The complete synthetic line fragment a raw field value renders as. */
export function displayForRaw(row: EcucRow, field: string, raw: string): string {
	const text = spanTextForRaw(row, field, raw);
	return field === 'value' && quotedParameterValue(row) ? `"${text}"` : text;
}

/** The text the field span holds: the rendered fragment without its syntax quotes. */
export function spanTextForRaw(row: EcucRow, field: string, raw: string): string {
	if (field === 'value') {
		return quotedParameterValue(row) ? escapeNewlines(raw) : raw;
	}
	return field === 'shortName' ? escapeNewlines(raw) : raw;
}

function buildNodeLine(row: EcucRow): LineBuilder {
	const builder = startLine(row.kind, row.id);
	append(builder, indent(row.level));
	if (row.kind === 'module') {
		append(builder, 'module ');
	}
	appendSearch(builder, row.label, 'label');
	appendNodeValue(builder, row);
	appendMetaParts(builder, row);
	appendEmptyContainer(builder, row);
	return builder;
}

function appendNodeValue(builder: LineBuilder, row: EcucRow): void {
	const value = displayValue(row);
	if (!isShownValue(row, value)) {
		return;
	}
	const shown = escapeNewlines(value);
	append(builder, ' = ');
	appendValueSpan(builder, row, shown);
	appendSearchSpan(builder, shown);
}

function isShownValue(row: EcucRow, value: string | undefined): value is string {
	if (value === undefined) {
		return false;
	}
	return row.kind === 'parameter' || row.kind === 'reference';
}

function appendValueSpan(builder: LineBuilder, row: EcucRow, shown: string): void {
	const raw = row.value;
	if (raw !== undefined && quotedParameterValue(row)) {
		// Quotes are syntax, not part of the editable value span. Keeping them
		// outside the span stops a direct edit from multiplying or deleting them.
		append(builder, '"');
		appendField(builder, escapeNewlines(raw), 'value', row.id);
		append(builder, '"');
		return;
	}
	if (row.kind === 'parameter') {
		appendField(builder, shown, 'value', row.id);
		return;
	}
	append(builder, shown);
}

function appendMetaParts(builder: LineBuilder, row: EcucRow): void {
	for (let index = 0; index < row.meta.length; index += 1) {
		appendMetaPart(builder, row, index);
	}
}

function appendMetaPart(builder: LineBuilder, row: EcucRow, index: number): void {
	const part = row.meta[index];
	if (part.cls === 'annotation') {
		return;
	}
	append(builder, ' ');
	const shortName = row.shortName;
	if (showsShortNameSpan(row, part, shortName)) {
		appendShortNameSpan(builder, row.id, shortName, part.text, index);
		return;
	}
	appendMetaSearchPart(builder, part.text, index);
}

function showsShortNameSpan(
	row: EcucRow,
	part: EcucRow['meta'][number],
	shortName: string | undefined
): shortName is string {
	if (part.cls !== 'short') {
		return false;
	}
	if (row.kind !== 'container') {
		return false;
	}
	return shortName !== undefined;
}

function appendShortNameSpan(
	builder: LineBuilder,
	nodeId: string,
	shortName: string,
	text: string,
	index: number
): void {
	// `shortPart` renders `"name"`; the editable span is the name inside.
	const displayed = escapeNewlines(text);
	if (!hasQuotedDisplay(displayed)) {
		appendMetaSearchPart(builder, text, index);
		return;
	}
	const searchStart = builder.length + 1;
	append(builder, '"');
	appendField(builder, escapeNewlines(shortName), 'shortName', nodeId);
	append(builder, '"');
	builder.searchSpans.push({
		field: 'meta',
		part: index,
		startColumn: searchStart,
		endColumn: builder.length + 1
	});
}

function appendMetaSearchPart(builder: LineBuilder, text: string, index: number): void {
	const displayed = escapeNewlines(text);
	append(builder, displayed);
	appendSearchSpan(builder, displayed, 'meta', index);
}

function appendEmptyContainer(builder: LineBuilder, row: EcucRow): void {
	if (row.kind === 'container' && row.empty) {
		append(builder, ' { }');
	}
}

/** Record the span of text already appended immediately before this call. */
function appendSearchSpan(
	builder: LineBuilder,
	text: string,
	field: SearchSpan['field'] = 'value',
	part?: number
): void {
	builder.searchSpans.push({
		field,
		...(part !== undefined ? { part } : {}),
		startColumn: builder.length - text.length + 1,
		endColumn: builder.length + 1
	});
}

function buildCommentLine(text: string, level: number, rowId: string): LineBuilder {
	const builder = startLine('annotation', rowId);
	append(builder, indent(level));
	append(builder, `/* ${escapeNewlines(text)} */`);
	return builder;
}

function buildBraceLine(open: boolean, level: number, rowId: string): LineBuilder {
	const builder = startLine('brace', rowId);
	append(builder, indent(level));
	append(builder, open ? '{' : '}');
	return builder;
}

function headerLines(header: EditorDocumentHeader | undefined): LineBuilder[] {
	const out: LineBuilder[] = [];
	if (header === undefined) {
		return out;
	}
	appendSchemaLine(out, header.schema);
	appendPackageLines(out, header.packages);
	if (out.length > 0) {
		out.push(startLine('blank'));
	}
	return out;
}

function appendSchemaLine(out: LineBuilder[], schema: string | undefined): void {
	if (schema === undefined || schema === '') {
		return;
	}
	const line = startLine('header');
	append(line, `schema ${schema}`);
	out.push(line);
}

function appendPackageLines(out: LineBuilder[], packages: readonly string[]): void {
	for (const pkg of packages) {
		const line = startLine('header');
		append(line, `package ${pkg}`);
		out.push(line);
	}
}

/** Build the complete synthetic text and its line map. */
export function buildSyntheticDocument(
	rows: readonly EcucRow[],
	header?: EditorDocumentHeader
): SyntheticDocument {
	return createSyntheticDocumentBuilder(header).append(rows, true);
}

/** Incremental builder for a row prefix that arrives in chunks. */
export interface SyntheticDocumentIncrement {
	/** Only the lines this append added; existing prefixes are never rewritten. */
	addedLines: SyntheticLine[];
	/** Folding ranges closed by this append (unsorted until the final document). */
	addedFoldingRanges: FoldingRange[];
	/** True when every added line sits after the previous prefix. */
	appendOnly: boolean;
	/** Present once the stream is complete (or when a full snapshot is needed). */
	completeDocument?: SyntheticDocument;
}

export interface SyntheticDocumentBuilder {
	/** Append the next row prefix; pass `complete` once the final rows arrived. */
	append(rows: readonly EcucRow[], complete?: boolean): SyntheticDocument;
	/** Streaming variant that reports only the appended lines/ranges. */
	appendIncremental(rows: readonly EcucRow[], complete?: boolean): SyntheticDocumentIncrement;
}

export function createSyntheticDocumentBuilder(
	header?: EditorDocumentHeader
): SyntheticDocumentBuilder {
	const rows: EcucRow[] = [];
	const flat = createFlattenStream({ braces: true, moduleGaps: true });
	const state: DocumentBuildState = {
		rows,
		builders: [],
		lines: [],
		openBraceLines: new Map<string, number>(),
		rowLine: new Map<string, number>(),
		folding: []
	};
	for (const builder of headerLines(header)) {
		pushLine(state, builder);
	}
	const appendRows = (nextRows: readonly EcucRow[], complete: boolean): void => {
		for (const row of nextRows) {
			rows.push(row);
		}
		for (const item of flat.append(nextRows, complete)) {
			appendFlatItem(state, item);
		}
	};
	const snapshot = (): SyntheticDocument => ({
		text: state.lines.map((line) => line.text).join('\n'),
		lines: state.lines.slice(),
		rowLine: state.rowLine,
		foldingRanges: state.folding.slice()
	});
	return {
		append(nextRows: readonly EcucRow[], complete = false): SyntheticDocument {
			appendRows(nextRows, complete);
			state.folding.sort((left, right) => left.startLine - right.startLine);
			return snapshot();
		},
		appendIncremental(nextRows: readonly EcucRow[], complete = false): SyntheticDocumentIncrement {
			const startLine = state.lines.length;
			const startFolding = state.folding.length;
			appendRows(nextRows, complete);
			const addedLines = state.lines.slice(startLine);
			const addedFoldingRanges = state.folding.slice(startFolding);
			const appendOnly = addedLines.every((line, index) => line.line === startLine + index + 1);
			let completeDocument: SyntheticDocument | undefined;
			if (complete) {
				state.folding.sort((left, right) => left.startLine - right.startLine);
				completeDocument = snapshot();
			}
			return { addedLines, addedFoldingRanges, appendOnly, ...(completeDocument ? { completeDocument } : {}) };
		}
	};
}

interface DocumentBuildState {
	rows: EcucRow[];
	builders: LineBuilder[];
	lines: SyntheticLine[];
	openBraceLines: Map<string, number>;
	rowLine: Map<string, number>;
	folding: FoldingRange[];
}

function pushLine(state: DocumentBuildState, builder: LineBuilder): void {
	builder.line = state.builders.length + 1;
	state.builders.push(builder);
	state.lines.push(toSyntheticLine(builder));
}

function appendFlatItem(state: DocumentBuildState, item: FlatRow): void {
	if (item.type === 'module-gap') {
		pushLine(state, startLine('module-gap'));
		return;
	}
	if (item.type === 'comment') {
		appendCommentRow(state, item);
		return;
	}
	if (item.type === 'node') {
		appendNodeRow(state, item);
		return;
	}
	appendBraceRow(state, item);
}

function appendCommentRow(state: DocumentBuildState, item: Extract<FlatRow, { type: 'comment' }>): void {
	pushLine(state, buildCommentLine(item.text, item.level, state.rows[item.rowIndex].id));
}

function appendNodeRow(state: DocumentBuildState, item: Extract<FlatRow, { type: 'node' }>): void {
	const row = state.rows[item.rowIndex];
	pushLine(state, buildNodeLine(row));
	const line = state.builders.length;
	state.rowLine.set(row.id, line);
	if (row.hasChildren && !row.empty) {
		state.openBraceLines.set(row.id, line);
	}
}

function appendBraceRow(
	state: DocumentBuildState,
	item: Extract<FlatRow, { type: 'brace-open' | 'brace-close' }>
): void {
	const row = state.rows[item.rowIndex];
	pushLine(state, buildBraceLine(item.type === 'brace-open', item.level, row.id));
	const line = state.builders.length;
	if (item.type === 'brace-open') {
		// The range starts on the owning node line, which is where Monaco's
		// folding and sticky-scroll headings belong.
		return;
	}
	closeBraceRange(state, row.id, line);
}

function closeBraceRange(state: DocumentBuildState, rowId: string, line: number): void {
	const start = state.openBraceLines.get(rowId);
	if (start === undefined) {
		return;
	}
	state.folding.push({ startLine: start, endLine: line });
	state.openBraceLines.delete(rowId);
}

function toSyntheticLine(builder: LineBuilder): SyntheticLine {
	return {
		line: builder.line,
		...(builder.rowId !== undefined ? { rowId: builder.rowId } : {}),
		kind: builder.lineKind,
		text: builder.parts.join(''),
		fieldSpans: builder.spans,
		searchSpans: builder.searchSpans
	};
}

/** Build one node line and its spans; used for a one-row host patch. */
export function syntheticRowLine(row: EcucRow): {
	text: string;
	fieldSpans: FieldSpan[];
	searchSpans: SearchSpan[];
} {
	const builder = buildNodeLine(row);
	return { text: builder.parts.join(''), fieldSpans: builder.spans, searchSpans: builder.searchSpans };
}

/** Map one Rust match's field offsets to 1-based columns on a synthetic line. */
export function searchRangeOnLine(
	line: SyntheticLine,
	match: { field: SearchSpan['field']; part?: number; start: number; end: number }
): { startColumn: number; endColumn: number } | undefined {
	const span = line.searchSpans.find(
		(candidate) => candidate.field === match.field && candidate.part === match.part
	);
	if (span === undefined) {
		return undefined;
	}
	const startColumn = span.startColumn + match.start;
	const endColumn = span.startColumn + match.end;
	if (endColumn <= startColumn || endColumn > span.endColumn) {
		return undefined;
	}
	return { startColumn, endColumn };
}

interface DiffLineText {
	text: string;
	searchSpans: SearchSpan[];
}

function cellLine(cell: DiffCell | undefined, row: DiffRow, hasChildren = row.hasChildren): DiffLineText {
	if (cell === undefined) {
		return { text: '', searchSpans: [] };
	}
	const line: DiffLineText = { text: cellPrefix(cell, row), searchSpans: [] };
	appendCellLabel(line, cell);
	appendCellValue(line, cell);
	appendCellMeta(line, cell);
	appendEmptyCellContainer(line, cell, hasChildren);
	appendChangedDefinition(line, cell, row);
	return line;
}

function cellPrefix(cell: DiffCell, row: DiffRow): string {
	return indent(row.level) + (cell.kind === 'module' ? 'module ' : '');
}

function appendCellLabel(line: DiffLineText, cell: DiffCell): void {
	const labelStart = line.text.length + 1;
	line.text += cell.label;
	line.searchSpans.push({ field: 'label', startColumn: labelStart, endColumn: line.text.length + 1 });
}

function appendCellValue(line: DiffLineText, cell: DiffCell): void {
	const value = diffCellValue(cell);
	if (!showsCellValue(cell, value)) {
		return;
	}
	line.text += ' = ';
	const shown = escapeNewlines(value);
	const valueStart = line.text.length + 1;
	line.text += shown;
	line.searchSpans.push({ field: 'value', startColumn: valueStart, endColumn: line.text.length + 1 });
}

function showsCellValue(cell: DiffCell, value: string | undefined): value is string {
	if (value === undefined) {
		return false;
	}
	return cell.kind === 'parameter' || cell.kind === 'reference';
}

function appendCellMeta(line: DiffLineText, cell: DiffCell): void {
	for (let index = 0; index < cell.meta.length; index += 1) {
		const part = cell.meta[index];
		if (part.cls === 'annotation') {
			continue;
		}
		line.text += ' ';
		const shown = escapeNewlines(part.text);
		const metaStart = line.text.length + 1;
		line.text += shown;
		line.searchSpans.push({ field: 'meta', part: index, startColumn: metaStart, endColumn: line.text.length + 1 });
	}
}

function appendEmptyCellContainer(line: DiffLineText, cell: DiffCell, hasChildren: boolean): void {
	if (cell.kind === 'container' && !hasChildren) {
		line.text += ' { }';
	}
}

function appendChangedDefinition(line: DiffLineText, cell: DiffCell, row: DiffRow): void {
	const changedFields = new Set(row.changes.map((change) => change.field));
	if (!hasDefinitionChange(changedFields)) {
		return;
	}
	// Monaco can only render a hunk when the text differs. These two fields
	// are part of the semantic change set but are not otherwise on the row.
	line.text += ` @${cell.definitionRef}`;
	if (cell.definitionDest !== undefined) {
		line.text += ` [${cell.definitionDest}]`;
	}
}

function hasDefinitionChange(changedFields: ReadonlySet<string>): boolean {
	return changedFields.has('definition ref') || changedFields.has('definition dest');
}

function commentText(cell: DiffCell | undefined, index: number, level: number): string {
	const text = cell?.comments?.[index];
	return text === undefined ? '' : `${indent(level)}/* ${escapeNewlines(text)} */`;
}

interface DiffSide {
	text: string[];
	searchSpans: SearchSpan[][];
	keys: (string | undefined)[];
	rowLine: Map<string, number>;
	folding: FoldingRange[];
}

function createDiffSide(): DiffSide {
	return { text: [], searchSpans: [], keys: [], rowLine: new Map(), folding: [] };
}

function sideCommentCount(cell: DiffCell | undefined): number {
	if (cell === undefined) {
		return 0;
	}
	const comments = cell.comments;
	if (comments === undefined) {
		return 0;
	}
	return comments.length;
}

function appendSideFolding(
	folding: FoldingRange[],
	side: DiffCell | undefined,
	startLine: number,
	endLine: number
): void {
	if (side === undefined) {
		return;
	}
	folding.push({ startLine, endLine });
}

function byStartLine(left: FoldingRange, right: FoldingRange): number {
	return left.startLine - right.startLine;
}

function toSyntheticDiffDocument(side: DiffSide): SyntheticDocument {
	return {
		// Sticky scroll converts a folding end to `end + 1`. The editor appends a
		// newline for the same reason: without it the outermost diff scope is
		// invalid and every sticky candidate is dropped.
		text: `${side.text.join('\n')}\n`,
		lines: side.text.map((text, index) => ({
			line: index + 1,
			...(side.keys[index] !== undefined ? { rowId: side.keys[index] } : {}),
			kind: 'diff',
			text,
			fieldSpans: [],
			searchSpans: side.searchSpans[index] ?? []
		})),
		rowLine: side.rowLine,
		foldingRanges: side.folding
	};
}

/** The per-side synthetic documents and the model-line -> row-key maps. */
export interface DiffSyntheticDocuments {
	left: SyntheticDocument;
	right: SyntheticDocument;
	leftLineKeys: (string | undefined)[];
	rightLineKeys: (string | undefined)[];
}

type DocumentSide = 'left' | 'right';

interface DiffBuild {
	document: DiffDocument;
	left: DiffSide;
	right: DiffSide;
	hasModule: Record<DocumentSide, boolean>;
}

function sideCell(row: DiffRow, side: DocumentSide): DiffCell | undefined {
	return side === 'left' ? row.left : row.right;
}

function sideHasChildren(document: DiffDocument, index: number, side: DocumentSide): boolean {
	const row = document.rows[index];
	const end = Math.min(document.rows.length, index + 1 + Math.max(0, row.subtreeSize));
	for (let child = index + 1; child < end; child += 1) {
		if (sideCell(document.rows[child], side) !== undefined) {
			return true;
		}
	}
	return false;
}

/**
 * A paired container whose two sides disagree about having children keeps the
 * block shape on both sides. Otherwise the empty side collapses to `Header { }`
 * and Monaco paints the parent header as the added/removed line while the
 * identical child text aligns across parents.
 */
function pairedBlock(document: DiffDocument, index: number): boolean {
	const row = document.rows[index];
	if (row.kind !== 'container' || row.left === undefined || row.right === undefined) {
		return false;
	}
	return sideHasChildren(document, index, 'left') !== sideHasChildren(document, index, 'right');
}

function emitSideLine(
	side: DiffSide,
	text: string,
	key?: string,
	spans: SearchSpan[] = []
): void {
	side.text.push(text);
	side.searchSpans.push(spans);
	side.keys.push(key);
}

function appendSideModuleGap(build: DiffBuild, row: DiffRow, sideName: DocumentSide): void {
	if (row.kind !== 'module') {
		return;
	}
	const side = build[sideName];
	if (build.hasModule[sideName]) {
		emitSideLine(side, '', undefined);
	}
	build.hasModule[sideName] = true;
}

function appendSideComments(build: DiffBuild, row: DiffRow, sideName: DocumentSide): void {
	const cell = sideCell(row, sideName);
	const count = sideCommentCount(cell);
	for (let index = 0; index < count; index += 1) {
		emitSideLine(build[sideName], commentText(cell, index, row.level), row.key);
	}
}

function appendSideCell(build: DiffBuild, row: DiffRow, sideName: DocumentSide, hasChildren: boolean): void {
	const cell = sideCell(row, sideName);
	if (cell === undefined) {
		return;
	}
	const line = cellLine(cell, row, hasChildren);
	emitSideLine(build[sideName], line.text, row.key, line.searchSpans);
}

function shouldOpenBlock(hasChildren: boolean, forceBlock: boolean): boolean {
	return hasChildren || forceBlock;
}


function openSideBlock(
	build: DiffBuild,
	row: DiffRow,
	index: number,
	sideName: DocumentSide,
	forceBlock: boolean
): number | undefined {
	const cell = sideCell(row, sideName);
	if (cell === undefined || !shouldOpenBlock(sideHasChildren(build.document, index, sideName), forceBlock)) {
		return undefined;
	}
	const startLine = build[sideName].rowLine.get(row.key);
	if (startLine === undefined) {
		return undefined;
	}
	emitSideLine(build[sideName], `${indent(row.level)}{`, row.key);
	return startLine;
}

function closeSideBlock(build: DiffBuild, row: DiffRow, sideName: DocumentSide, startLine: number | undefined): void {
	if (startLine === undefined) {
		return;
	}
	const side = build[sideName];
	emitSideLine(side, `${indent(row.level)}}`, row.key);
	appendSideFolding(side.folding, sideCell(row, sideName), startLine, side.text.length);
}

function isPairedRow(row: DiffRow): boolean {
	return row.left !== undefined && row.right !== undefined;
}

/** Direct child row indexes of `parentIndex`; -1 walks the root siblings. */
function directChildIndices(document: DiffDocument, parentIndex: number): number[] {
	const rows = document.rows;
	const start = parentIndex < 0 ? 0 : parentIndex + 1;
	const end =
		parentIndex < 0
			? rows.length
			: Math.min(rows.length, parentIndex + 1 + Math.max(0, rows[parentIndex].subtreeSize));
	const children: number[] = [];
	let at = start;
	while (at < end) {
		children.push(at);
		at += 1 + Math.max(0, rows[at].subtreeSize);
	}
	return children;
}

/**
 * A blank line between sibling containers gives the line diff an unchanged anchor.
 * Without it, a changed or removed container's closing brace can be grouped with
 * the next container's header, showing one hunk across two nodes. Both sides get
 * the blank even when one side lacks the container, so the side that keeps the
 * siblings has an anchor on each side of the gap.
 */
function shouldEmitSiblingBoundary(document: DiffDocument, index: number): boolean {
	const row = document.rows[index];
	if (row.kind !== 'container') {
		return false;
	}
	const next = document.rows[index + 1 + (row.hasChildren ? Math.max(0, row.subtreeSize) : 0)];
	return next !== undefined && next.level <= row.level;
}

function emitSiblingBoundary(build: DiffBuild, index: number): void {
	if (!shouldEmitSiblingBoundary(build.document, index)) {
		return;
	}
	emitSideLine(build.left, '', undefined);
	emitSideLine(build.right, '', undefined);
}

function synchronizeSides(build: DiffBuild): void {
	while (build.left.text.length < build.right.text.length) {
		emitSideLine(build.left, '', undefined);
	}
	while (build.right.text.length < build.left.text.length) {
		emitSideLine(build.right, '', undefined);
	}
}

function emitPairedRow(build: DiffBuild, index: number): void {
	const row = build.document.rows[index];
	const forceBlock = pairedBlock(build.document, index);
	for (const sideName of ['left', 'right'] as const) {
		appendSideModuleGap(build, row, sideName);
		appendSideComments(build, row, sideName);
		const hasChildren = sideHasChildren(build.document, index, sideName);
		appendSideCell(build, row, sideName, hasChildren || forceBlock);
		build[sideName].rowLine.set(row.key, build[sideName].text.length);
	}
	const starts = {
		left: openSideBlock(build, row, index, 'left', forceBlock),
		right: openSideBlock(build, row, index, 'right', forceBlock)
	};
	emitSiblingGroup(build, directChildIndices(build.document, index));
	closeSideBlock(build, row, 'left', starts.left);
	closeSideBlock(build, row, 'right', starts.right);
	emitSiblingBoundary(build, index);
}

/**
 * A row that exists only on its own side. Its descendants keep the same shape as
 * the side's own document; boundaries still emit on both sides so the opposite
 * pane keeps its unchanged anchors.
 */
function emitOneSidedSubtree(build: DiffBuild, index: number, sideName: DocumentSide): void {
	const row = build.document.rows[index];
	if (sideCell(row, sideName) === undefined) {
		return;
	}
	appendSideModuleGap(build, row, sideName);
	appendSideComments(build, row, sideName);
	const hasChildren = sideHasChildren(build.document, index, sideName);
	appendSideCell(build, row, sideName, hasChildren);
	build[sideName].rowLine.set(row.key, build[sideName].text.length);
	const start = openSideBlock(build, row, index, sideName, false);
	for (const child of directChildIndices(build.document, index)) {
		const childRow = build.document.rows[child];
		if (isPairedRow(childRow)) {
			emitPairedRow(build, child);
			continue;
		}
		const childSide = sideCell(childRow, sideName) !== undefined ? sideName : sideName === 'left' ? 'right' : 'left';
		emitOneSidedSubtree(build, child, childSide);
	}
	closeSideBlock(build, row, sideName, start);
	emitSiblingBoundary(build, index);
}

/**
 * Emits a one-sided subtree and pads the opposite side to the same height, so a
 * nested sibling followed by a closing brace stays aligned in both panes.
 */
function emitPaddedOneSided(build: DiffBuild, index: number, sideName: DocumentSide): void {
	const leftBefore = build.left.text.length;
	const rightBefore = build.right.text.length;
	emitOneSidedSubtree(build, index, sideName);
	const leftDelta = build.left.text.length - leftBefore;
	const rightDelta = build.right.text.length - rightBefore;
	for (let line = rightDelta; line < leftDelta; line += 1) {
		emitSideLine(build.right, '', undefined);
	}
	for (let line = leftDelta; line < rightDelta; line += 1) {
		emitSideLine(build.left, '', undefined);
	}
}

/**
 * Emits two unmatched sibling subtrees as one aligned visual band. Each logical
 * line is emitted on both sides, padding the shorter side with a blank line;
 * children are zipped by ordinal recursively.
 */
function emitAlignedPair(build: DiffBuild, leftIndex: number, rightIndex: number): void {
	const leftRow = build.document.rows[leftIndex];
	const rightRow = build.document.rows[rightIndex];
	const leftCell = requireLeftCell(leftRow);
	const rightCell = requireRightCell(rightRow);

	const leftGap = leftRow.kind === 'module' && build.hasModule.left;
	const rightGap = rightRow.kind === 'module' && build.hasModule.right;
	if (leftRow.kind === 'module') {
		build.hasModule.left = true;
	}
	if (rightRow.kind === 'module') {
		build.hasModule.right = true;
	}
	if (leftGap || rightGap) {
		emitSideLine(build.left, '', undefined);
		emitSideLine(build.right, '', undefined);
	}

	const leftComments = sideCommentCount(leftCell);
	const rightComments = sideCommentCount(rightCell);
	const comments = Math.max(leftComments, rightComments);
	for (let comment = 0; comment < comments; comment += 1) {
		const hasLeft = comment < leftComments;
		const hasRight = comment < rightComments;
		emitSideLine(
			build.left,
			hasLeft ? commentText(leftCell, comment, leftRow.level) : '',
			hasLeft ? leftRow.key : undefined
		);
		emitSideLine(
			build.right,
			hasRight ? commentText(rightCell, comment, rightRow.level) : '',
			hasRight ? rightRow.key : undefined
		);
	}

	const leftHasChildren = sideHasChildren(build.document, leftIndex, 'left');
	const rightHasChildren = sideHasChildren(build.document, rightIndex, 'right');
	const leftLine = cellLine(leftCell, leftRow, leftHasChildren);
	const rightLine = cellLine(rightCell, rightRow, rightHasChildren);
	emitSideLine(build.left, leftLine.text, leftRow.key, leftLine.searchSpans);
	build.left.rowLine.set(leftRow.key, build.left.text.length);
	emitSideLine(build.right, rightLine.text, rightRow.key, rightLine.searchSpans);
	build.right.rowLine.set(rightRow.key, build.right.text.length);

	let leftStart: number | undefined;
	let rightStart: number | undefined;
	if (leftHasChildren || rightHasChildren) {
		if (leftHasChildren) {
			leftStart = build.left.rowLine.get(leftRow.key);
			emitSideLine(build.left, `${indent(leftRow.level)}{`, leftRow.key);
		} else {
			emitSideLine(build.left, '', undefined);
		}
		if (rightHasChildren) {
			rightStart = build.right.rowLine.get(rightRow.key);
			emitSideLine(build.right, `${indent(rightRow.level)}{`, rightRow.key);
		} else {
			emitSideLine(build.right, '', undefined);
		}
	}

	if (leftHasChildren || rightHasChildren) {
		const leftChildren = directChildIndices(build.document, leftIndex);
		const rightChildren = directChildIndices(build.document, rightIndex);
		const count = Math.max(leftChildren.length, rightChildren.length);
		for (let child = 0; child < count; child += 1) {
			const leftChild = leftChildren[child];
			const rightChild = rightChildren[child];
			if (leftChild !== undefined && rightChild !== undefined) {
				emitAlignedPair(build, leftChild, rightChild);
			} else if (leftChild !== undefined) {
				emitPaddedOneSided(build, leftChild, 'left');
			} else if (rightChild !== undefined) {
				emitPaddedOneSided(build, rightChild, 'right');
			}
		}
	}

	if (leftStart !== undefined || rightStart !== undefined) {
		if (leftStart !== undefined) {
			emitSideLine(build.left, `${indent(leftRow.level)}}`, leftRow.key);
			appendSideFolding(build.left.folding, leftCell, leftStart, build.left.text.length);
		} else {
			emitSideLine(build.left, '', undefined);
		}
		if (rightStart !== undefined) {
			emitSideLine(build.right, `${indent(rightRow.level)}}`, rightRow.key);
			appendSideFolding(build.right.folding, rightCell, rightStart, build.right.text.length);
		} else {
			emitSideLine(build.right, '', undefined);
		}
	}

	emitSiblingBoundary(build, leftIndex);
	emitSiblingBoundary(build, rightIndex);
}

function requireLeftCell(row: DiffRow): DiffCell {
	if (row.left === undefined) {
		throw new Error(`unmatched left row ${row.key} has no left cell`);
	}
	return row.left;
}

function requireRightCell(row: DiffRow): DiffCell {
	if (row.right === undefined) {
		throw new Error(`unmatched right row ${row.key} has no right cell`);
	}
	return row.right;
}

function emitSiblingGroup(build: DiffBuild, indices: readonly number[]): void {
	let at = 0;
	while (at < indices.length) {
		const row = build.document.rows[indices[at]];
		if (isPairedRow(row)) {
			emitPairedRow(build, indices[at]);
			at += 1;
			continue;
		}
		const leftRun: number[] = [];
		const rightRun: number[] = [];
		while (at < indices.length && !isPairedRow(build.document.rows[indices[at]])) {
			const index = indices[at];
			const runRow = build.document.rows[index];
			if (runRow.left !== undefined) {
				leftRun.push(index);
			}
			if (runRow.right !== undefined) {
				rightRun.push(index);
			}
			at += 1;
		}
		if (leftRun.length > 0 && rightRun.length > 0) {
			synchronizeSides(build);
		}
		const mixedRun = leftRun.length > 0 && rightRun.length > 0;
		const count = Math.max(leftRun.length, rightRun.length);
		for (let ordinal = 0; ordinal < count; ordinal += 1) {
			const leftIndex = leftRun[ordinal];
			const rightIndex = rightRun[ordinal];
			if (leftIndex !== undefined && rightIndex !== undefined) {
				emitAlignedPair(build, leftIndex, rightIndex);
			} else if (leftIndex !== undefined) {
				if (mixedRun) {
					emitPaddedOneSided(build, leftIndex, 'left');
				} else {
					emitOneSidedSubtree(build, leftIndex, 'left');
				}
			} else if (rightIndex !== undefined) {
				if (mixedRun) {
					emitPaddedOneSided(build, rightIndex, 'right');
				} else {
					emitOneSidedSubtree(build, rightIndex, 'right');
				}
			}
		}
	}
}

/** Serialize the merged diff rows into two independently shaped synthetic documents. */
function finishDocuments(build: { left: DiffSide; right: DiffSide }): DiffSyntheticDocuments {
	build.left.folding.sort(byStartLine);
	build.right.folding.sort(byStartLine);
	return {
		left: toSyntheticDiffDocument(build.left),
		right: toSyntheticDiffDocument(build.right),
		leftLineKeys: [...build.left.keys, undefined],
		rightLineKeys: [...build.right.keys, undefined]
	};
}

export function buildDiffSyntheticDocuments(document: DiffDocument): DiffSyntheticDocuments {
	const build: DiffBuild = {
		document,
		left: createDiffSide(),
		right: createDiffSide(),
		hasModule: { left: false, right: false }
	};
	emitSiblingGroup(build, directChildIndices(document, -1));
	return finishDocuments(build);
}
