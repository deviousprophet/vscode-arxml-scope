import * as assert from 'assert';

import type { EcucRow } from '../../core/ecuc/renderRows';
import { buildRows } from '../../core/ecuc/renderRows';
import { scanEcucValues } from '../../core/ecuc/scanner';
import { buildNodeIndex } from '../../core/ecuc/nodeId';
import type { DiffCell, DiffDocument, DiffRow } from '../../core/diff/diffModel';
import { buildDiffDocument } from '../../core/diff/diffModel';
import { fixtureText } from '../core/modelTestUtils';
import {
	compareEditFlushOrder,
	draftKey,
	remapDraftMap,
	remapDraftNodeId,
	remapNodeId,
	resolveRenameIntents,
	type DraftEntry,
	type RenameIntent,
	type RenameResolution
} from '../../core/ecuc/editOrder';
import { fieldTextFromWholeLine } from '../../core/ecuc/lineEdit';
import {
	buildDiffSyntheticDocuments,
	buildSyntheticDocument,
	createSyntheticDocumentBuilder,
	displayForRaw,
	searchRangeOnLine,
	spanTextForRaw
} from '../../webview/monaco/synthetic';
import { tokenizeEcucLine } from '../../webview/monaco/tokens';

function moduleRow(): EcucRow {
	return {
		id: 'module:m#0',
		kind: 'module',
		level: 1,
		parentId: null,
		subtreeSize: 2,
		posinset: 1,
		setsize: 1,
		hasChildren: true,
		label: 'P.Preview',
		shortName: 'Preview',
		definitionRef: '/P/Preview',
		title: '/P/Preview',
		meta: [{ cls: 'short', text: '"Preview"', title: 'Preview' }],
		haystack: 'p.preview preview'
	};
}

function containerRow(): EcucRow {
	return {
		id: 'container:m#0/c#0',
		kind: 'container',
		level: 2,
		parentId: 'module:m#0',
		subtreeSize: 1,
		posinset: 1,
		setsize: 1,
		hasChildren: true,
		label: 'Items',
		shortName: 'Items',
		definitionRef: '/P/Items',
		title: '/P/Items',
		meta: [{ cls: 'short', text: '"Items"', title: 'Items' }],
		haystack: 'items items'
	};
}

function parameterRow(): EcucRow {
	return {
		id: 'container:m#0/c#0/param:P0000#0',
		kind: 'parameter',
		level: 3,
		parentId: 'container:m#0/c#0',
		subtreeSize: 0,
		posinset: 1,
		setsize: 1,
		hasChildren: false,
		label: 'P0000',
		definitionRef: '/P/P0000',
		value: '0',
		shownValue: '0',
		valueKind: 'numeric',
		title: '/P/P0000',
		meta: [],
		haystack: 'p0000 0'
	};
}

function referenceRow(): EcucRow {
	return {
		id: 'container:m#0/c#0/ref:R0000#0',
		kind: 'reference',
		level: 3,
		parentId: 'container:m#0/c#0',
		subtreeSize: 0,
		posinset: 2,
		setsize: 2,
		hasChildren: false,
		label: 'R0000',
		definitionRef: '/P/R0000',
		value: '/P/Target',
		shownValue: '/P/Target',
		target: '/P/Target',
		title: '/P/R0000',
		meta: [],
		haystack: 'r0000 /p/target'
	};
}

/** A container with no DEFINITION-REF: no label, so the line starts with its short name. */
function noLabelContainerRow(): EcucRow {
	return {
		id: 'container:m#0/c#1',
		kind: 'container',
		level: 2,
		parentId: 'module:m#0',
		subtreeSize: 0,
		posinset: 2,
		setsize: 2,
		hasChildren: false,
		label: '',
		shortName: 'EmptyDef',
		definitionRef: '',
		title: '',
		meta: [{ cls: 'short', text: '"EmptyDef"', title: 'EmptyDef' }],
		empty: true,
		haystack: 'emptydef'
	};
}

function rows(): EcucRow[] {
	return [moduleRow(), containerRow(), parameterRow()];
}

/** A textual parameter: the host value is bare and the shown value is quoted. */
function textualParameterRow(value = 'generated performance row 1'): EcucRow {
	return {
		...parameterRow(),
		id: 'container:m#0/c#0/param:Note#0',
		label: 'Note',
		value,
		shownValue: `"${value}"`,
		valueKind: 'textual',
		parameterType: 'String'
	};
}

function diffCell(row: EcucRow): DiffCell {
	return {
		kind: row.kind,
		label: row.label,
		shortName: row.shortName,
		definitionRef: row.definitionRef,
		shownValue: row.shownValue,
		value: row.value,
		valueKind: row.valueKind,
		target: row.target,
		contextPaths: row.contextPaths,
		meta: row.meta,
		range: { start: 0, end: 0 }
	};
}

function diffRow(row: EcucRow, status: DiffRow['status'], key: string): DiffRow {
	return {
		key,
		parentKey: row.parentId,
		level: row.level,
		posinset: row.posinset,
		setsize: row.setsize,
		kind: row.kind,
		hasChildren: row.hasChildren,
		subtreeSize: row.subtreeSize,
		status,
		left: diffCell(row),
		right: diffCell(row),
		changes: [],
		haystack: row.haystack
	};
}

/** One side only, the shape the merged list produces for an added/removed subtree. */
function oneSidedDiffRow(
	row: EcucRow,
	status: 'added' | 'removed',
	key: string,
	side: 'left' | 'right'
): DiffRow {
	return {
		key,
		parentKey: row.parentId,
		level: row.level,
		posinset: row.posinset,
		setsize: row.setsize,
		kind: row.kind,
		hasChildren: row.hasChildren,
		subtreeSize: row.subtreeSize,
		status,
		left: side === 'left' ? diffCell(row) : undefined,
		right: side === 'right' ? diffCell(row) : undefined,
		changes: [],
		haystack: row.haystack
	};
}

function diffFixture(leftFixture: string, rightFixture: string): DiffDocument {
	const side = (text: string) => {
		const model = scanEcucValues(text);
		const index = buildNodeIndex(model);
		return { rows: buildRows(model).rows, rangeOf: (id: string) => index.byId.get(id)?.range };
	};
	const left = side(fixtureText(leftFixture));
	const right = side(fixtureText(rightFixture));
	return buildDiffDocument(
		{ name: 'left.arxml', path: '/work/left.arxml' },
		{ name: 'right.arxml', path: '/work/right.arxml' },
		left.rows,
		right.rows,
		left.rangeOf,
		right.rangeOf,
		undefined,
		{ semanticMatching: true }
	);
}

/** A removed subtree, an added one and a shared one, as the merged list produces them. */
function namedModule(
	id: string,
	label: string,
	shortName: string,
	subtreeSize = 0
): EcucRow {
	return {
		...moduleRow(),
		id,
		subtreeSize,
		hasChildren: subtreeSize > 0,
		label,
		shortName,
		definitionRef: `/P/${shortName}`,
		title: `/P/${shortName}`,
		meta: [{ cls: 'short', text: `"${shortName}"`, title: shortName }],
		haystack: `${label} ${shortName}`.toLowerCase()
	};
}

function namedContainer(
	id: string,
	parentId: string,
	label: string,
	shortName: string,
	subtreeSize = 0
): EcucRow {
	return {
		...containerRow(),
		id,
		parentId,
		subtreeSize,
		hasChildren: subtreeSize > 0,
		label,
		shortName,
		definitionRef: `/P/${shortName}`,
		title: `/P/${shortName}`,
		meta: [{ cls: 'short', text: `"${shortName}"`, title: shortName }],
		haystack: `${label} ${shortName}`.toLowerCase()
	};
}

function namedParameter(id: string, parentId: string, label: string): EcucRow {
	return {
		...parameterRow(),
		id,
		parentId,
		label,
		definitionRef: `/P/${label}`,
		title: `/P/${label}`,
		value: '1',
		shownValue: '1',
		haystack: `${label} 1`.toLowerCase()
	};
}

function oneSidedDiffDocument(): DiffDocument {
	const removedModule: EcucRow = {
		...moduleRow(),
		id: 'module:removed#0',
		subtreeSize: 3,
		label: 'P.RemovedMod',
		shortName: 'RemovedMod',
		definitionRef: '/P/RemovedMod',
		title: '/P/RemovedMod',
		meta: [{ cls: 'short', text: '"RemovedMod"', title: 'RemovedMod' }],
		haystack: 'p.removedmod removedmod'
	};
	const removedContainer: EcucRow = {
		...containerRow(),
		id: 'container:removed#0',
		parentId: 'module:removed#0',
		subtreeSize: 2,
		label: 'RemovedItems',
		shortName: 'RemovedItems',
		definitionRef: '/P/RemovedMod/RemovedItems',
		title: '/P/RemovedMod/RemovedItems',
		meta: [{ cls: 'short', text: '"RemovedItems"', title: 'RemovedItems' }],
		haystack: 'removeditems removeditems'
	};
	const removedParameter: EcucRow = {
		...parameterRow(),
		id: 'container:removed#0/param:RemovedValue#0',
		parentId: 'container:removed#0',
		label: 'RemovedValue',
		definitionRef: '/P/RemovedMod/RemovedItems/RemovedValue'
	};
	const removedReference: EcucRow = {
		...referenceRow(),
		id: 'container:removed#0/ref:RemovedRef#0',
		parentId: 'container:removed#0',
		label: 'RemovedRef',
		definitionRef: '/P/RemovedMod/RemovedItems/RemovedRef',
		value: '/P/Target',
		shownValue: '/P/Target',
		target: '/P/Target'
	};
	const addedModule: EcucRow = {
		...moduleRow(),
		id: 'module:added#0',
		subtreeSize: 3,
		label: 'P.AddedMod',
		shortName: 'AddedMod',
		definitionRef: '/P/AddedMod',
		title: '/P/AddedMod',
		meta: [{ cls: 'short', text: '"AddedMod"', title: 'AddedMod' }],
		haystack: 'p.addedmod addedmod'
	};
	const addedContainer: EcucRow = {
		...containerRow(),
		id: 'container:added#0',
		parentId: 'module:added#0',
		subtreeSize: 2,
		label: 'AddedItems',
		shortName: 'AddedItems',
		definitionRef: '/P/AddedMod/AddedItems',
		title: '/P/AddedMod/AddedItems',
		meta: [{ cls: 'short', text: '"AddedItems"', title: 'AddedItems' }],
		haystack: 'addeditems addeditems'
	};
	const addedParameter: EcucRow = {
		...parameterRow(),
		id: 'container:added#0/param:AddedValue#0',
		parentId: 'container:added#0',
		label: 'AddedValue',
		definitionRef: '/P/AddedMod/AddedItems/AddedValue'
	};
	const addedReference: EcucRow = {
		...referenceRow(),
		id: 'container:added#0/ref:AddedRef#0',
		parentId: 'container:added#0',
		label: 'AddedRef',
		definitionRef: '/P/AddedMod/AddedItems/AddedRef',
		value: '/P/Target',
		shownValue: '/P/Target',
		target: '/P/Target'
	};
	const sharedModule: EcucRow = {
		...moduleRow(),
		id: 'module:shared#0',
		subtreeSize: 2,
		label: 'P.Shared',
		shortName: 'Shared',
		definitionRef: '/P/Shared',
		title: '/P/Shared',
		meta: [{ cls: 'short', text: '"Shared"', title: 'Shared' }],
		haystack: 'p.shared shared'
	};
	const sharedContainer: EcucRow = {
		...containerRow(),
		id: 'container:shared#0',
		parentId: 'module:shared#0',
		label: 'SharedItems',
		shortName: 'SharedItems',
		definitionRef: '/P/Shared/SharedItems',
		title: '/P/Shared/SharedItems',
		meta: [{ cls: 'short', text: '"SharedItems"', title: 'SharedItems' }],
		haystack: 'shareditems shareditems'
	};
	const sharedParameter: EcucRow = {
		...parameterRow(),
		id: 'container:shared#0/param:SharedValue#0',
		parentId: 'container:shared#0',
		label: 'SharedValue',
		definitionRef: '/P/Shared/SharedItems/SharedValue'
	};
	return {
		left: { name: 'left.arxml', path: 'left.arxml' },
		right: { name: 'right.arxml', path: 'right.arxml' },
		leftHeader: { packages: ['P.Preview'] },
		rightHeader: { packages: ['P.Preview'] },
		labels: ['left.arxml', 'right.arxml'],
		rows: [
			oneSidedDiffRow(removedModule, 'removed', 'module:removed#0', 'left'),
			oneSidedDiffRow(removedContainer, 'removed', 'container:removed#0', 'left'),
			oneSidedDiffRow(removedParameter, 'removed', 'container:removed#0/param:RemovedValue#0', 'left'),
			oneSidedDiffRow(removedReference, 'removed', 'container:removed#0/ref:RemovedRef#0', 'left'),
			oneSidedDiffRow(addedModule, 'added', 'module:added#0', 'right'),
			oneSidedDiffRow(addedContainer, 'added', 'container:added#0', 'right'),
			oneSidedDiffRow(addedParameter, 'added', 'container:added#0/param:AddedValue#0', 'right'),
			oneSidedDiffRow(addedReference, 'added', 'container:added#0/ref:AddedRef#0', 'right'),
			diffRow(sharedModule, 'unchanged', 'module:shared#0'),
			diffRow(sharedContainer, 'unchanged', 'container:shared#0'),
			diffRow(sharedParameter, 'unchanged', 'container:shared#0/param:SharedValue#0')
		],
		summary: { changed: 0, added: 4, removed: 4, unchanged: 3, renamed: 0 },
		semanticSkipped: 0
	};
}

/** Re-key the pending draft and the in-flight edit with each proved host pair. */
function rekeyAfterRename(
	pending: Map<string, DraftEntry>,
	inflight: Map<number, DraftEntry & { editId: number }>,
	pairs: readonly RenameResolution[]
): void {
	for (const pair of pairs) {
		remapDraftMap(pending, pair.oldId, pair.newId);
		for (const [editId, edit] of Array.from(inflight)) {
			const next = remapDraftNodeId(edit, pair.oldId, pair.newId);
			if (next !== undefined) {
				inflight.set(editId, next);
			}
		}
	}
}

suite('synthetic ECUC document', () => {
	test('serializes the Document rows, edits spans and folding ranges', () => {
		const document = buildSyntheticDocument(rows(), { schema: '00048', packages: ['P.Preview'] });
		const lines = document.text.split('\n');
		assert.deepStrictEqual(lines, [
			'schema 00048',
			'package P.Preview',
			'',
			'module P.Preview "Preview"',
			'{',
			'    Items "Items"',
			'    {',
			'        P0000 = 0',
			'    }',
			'}'
		]);
		assert.strictEqual(document.rowLine.get('module:m#0'), 4);
		assert.strictEqual(document.rowLine.get('container:m#0/c#0'), 6);
		assert.strictEqual(document.rowLine.get('container:m#0/c#0/param:P0000#0'), 8);

		const parameter = document.lines[7];
		assert.deepStrictEqual(parameter.fieldSpans, [
			{
				field: 'value',
				nodeId: 'container:m#0/c#0/param:P0000#0',
				startColumn: 17,
				endColumn: 18,
				text: '0'
			}
		]);
		const container = document.lines[5];
		assert.deepStrictEqual(container.fieldSpans, [
			{
				field: 'shortName',
				nodeId: 'container:m#0/c#0',
				startColumn: 12,
				endColumn: 17,
				text: 'Items'
			}
		]);
		assert.deepStrictEqual(document.foldingRanges, [
			{ startLine: 4, endLine: 10 },
			{ startLine: 6, endLine: 9 }
		]);
	});

	test('REC-43 incremental prefix builds equal the all-at-once document across chunks', () => {
		const header = { schema: '00048', packages: ['P.Preview'] };
		const full = buildSyntheticDocument(rows(), header);
		const stream = createSyntheticDocumentBuilder(header);
		const all = rows();
		// Split inside open braces: each chunk ends with braces still open.
		stream.append(all.slice(0, 1), false);
		stream.append(all.slice(1, 2), false);
		const assembled = stream.append(all.slice(2), true);
		assert.deepStrictEqual(assembled, full);
		assert.strictEqual(assembled.text, full.text);
		assert.strictEqual(assembled.lines.length, full.lines.length);
		assert.deepStrictEqual([...assembled.rowLine], [...full.rowLine]);
		assert.deepStrictEqual(assembled.foldingRanges, full.foldingRanges);
		assert.deepStrictEqual(assembled.lines, full.lines);
	});

	test('REC-44 incremental prefix builds place the module gap when a later module streams', () => {
		const first = { ...parameterRow(), kind: 'module' as const, id: 'module:m#0', label: 'A' };
		const second = { ...parameterRow(), kind: 'module' as const, id: 'module:m#1', label: 'B' };
		const full = buildSyntheticDocument([first, second], { schema: '00048', packages: [] });
		const stream = createSyntheticDocumentBuilder({ schema: '00048', packages: [] });
		stream.append([first], false);
		const assembled = stream.append([second], true);
		assert.deepStrictEqual(assembled, full);
	});

	test('REC-45 incremental streaming appends report only new lines and match the full build', () => {
		const header = { schema: '00048', packages: ['P.Preview'] };
		const all = rows();
		const full = buildSyntheticDocument(all, header);
		const stream = createSyntheticDocumentBuilder(header);
		const lineTexts: string[] = [];
		const folding: { startLine: number; endLine: number }[] = [];
		const chunks = [all.slice(0, 1), all.slice(1, 2), all.slice(2)];
		for (const [index, chunk] of chunks.entries()) {
			const complete = index === chunks.length - 1;
			const incremented = stream.appendIncremental(chunk, complete);
			assert.strictEqual(incremented.appendOnly, true);
			assert.ok(incremented.addedLines.every((line, at, lines) => at === 0 || line.line > lines[at - 1].line));
			lineTexts.push(...incremented.addedLines.map((line) => line.text));
			folding.push(...incremented.addedFoldingRanges);
			if (complete) {
				assert.ok(incremented.completeDocument);
				assert.deepStrictEqual(incremented.completeDocument, full);
			} else {
				assert.strictEqual(incremented.completeDocument, undefined);
			}
		}
		const headerLines = buildSyntheticDocument([], header).lines.map((line) => line.text);
		assert.deepStrictEqual([...headerLines, ...lineTexts], full.lines.map((line) => line.text));
		folding.sort((left, right) => left.startLine - right.startLine || left.endLine - right.endLine);
		assert.deepStrictEqual(folding, full.foldingRanges);
	});

	test('a container with no definition label starts with its short name as the node label', () => {
		const row = noLabelContainerRow();
		const document = buildSyntheticDocument([moduleRow(), row]);
		const line = document.lines[2];
		assert.strictEqual(line.text, '     "EmptyDef" { }');
		assert.deepStrictEqual(line.fieldSpans, [
			{
				field: 'shortName',
				nodeId: row.id,
				startColumn: 7,
				endColumn: 15,
				text: 'EmptyDef'
			}
		]);
		const tokens = tokenizeEcucLine(line.text);
		assert.deepStrictEqual(tokens, [
			{ start: 5, length: 10, type: 'type' },
			{ start: 16, length: 3, type: 'delimiter' }
		]);
	});

	test('a textual value keeps its quotes outside the editable span', () => {
		const row = textualParameterRow();
		const document = buildSyntheticDocument([moduleRow(), containerRow(), row]);
		const line = document.lines[4];
		assert.strictEqual(line.text, '        Note = "generated performance row 1"');
		const span = line.fieldSpans[0];
		assert.strictEqual(span.field, 'value');
		assert.strictEqual(span.text, 'generated performance row 1');
		const opening = line.text.indexOf('"');
		assert.strictEqual(span.startColumn, opening + 2, 'the span starts after the opening quote');
		assert.strictEqual(span.endColumn, line.text.length, 'the span ends before the closing quote');
		assert.strictEqual(line.text[span.startColumn - 1], 'g');
		assert.strictEqual(line.text[span.startColumn - 2], '"');
		assert.strictEqual(line.text[span.endColumn - 1], '"');
	});

	test('displayForRaw builds the rendered fragment and spanTextForRaw keeps it bare', () => {
		const textual = textualParameterRow();
		assert.strictEqual(displayForRaw(textual, 'value', 'say "hi"'), '"say "hi""');
		assert.strictEqual(displayForRaw(textual, 'value', 'a\nb'), '"a\\nb"');
		assert.strictEqual(displayForRaw(textual, 'value', ''), '""');
		assert.strictEqual(displayForRaw(parameterRow(), 'value', '42'), '42');
		assert.strictEqual(displayForRaw(containerRow(), 'shortName', 'Items2'), 'Items2');
		assert.strictEqual(displayForRaw(containerRow(), 'definitionRef', '/P/Items2'), '/P/Items2');

		assert.strictEqual(spanTextForRaw(textual, 'value', 'say "hi"'), 'say "hi"');
		assert.strictEqual(spanTextForRaw(textual, 'value', 'a\nb'), 'a\\nb');
		assert.strictEqual(spanTextForRaw(textual, 'value', ''), '');
		assert.strictEqual(spanTextForRaw(parameterRow(), 'value', '42'), '42');
		assert.strictEqual(spanTextForRaw(containerRow(), 'shortName', 'Items'), 'Items');
	});

	test('an empty or quote-carrying textual value stays inside one pair of quotes', () => {
		const cases: [string, string][] = [
			['', '        Note = ""'],
			['say "hi"', '        Note = "say "hi""']
		];
		for (const [value, expected] of cases) {
			const document = buildSyntheticDocument([moduleRow(), containerRow(), textualParameterRow(value)]);
			const line = document.lines[4];
			assert.strictEqual(line.text, expected);
			const span = line.fieldSpans[0];
			assert.strictEqual(span.text, value);
			if (value === '') {
				assert.strictEqual(span.startColumn, span.endColumn, 'an empty value is a collapsed span between the quotes');
			}
		}
	});

	test('a numeric value that looks quoted stays bare', () => {
		const row: EcucRow = { ...parameterRow(), value: '"42"', shownValue: '"42"' };
		const document = buildSyntheticDocument([moduleRow(), containerRow(), row]);
		const line = document.lines[4];
		assert.strictEqual(line.text, '        P0000 = "42"');
		const span = line.fieldSpans[0];
		assert.strictEqual(span.text, '"42"');
		assert.strictEqual(span.startColumn, line.text.indexOf('= ') + 3);
		assert.strictEqual(span.endColumn, line.text.length + 1);
		assert.strictEqual(displayForRaw(row, 'value', '"42"'), '"42"', 'a numeric row never gains syntax quotes');
	});

	test('a container short name is the editable text inside its quotes', () => {
		const document = buildSyntheticDocument(rows());
		const line = document.lines[2];
		assert.strictEqual(line.text, '    Items "Items"');
		const span = line.fieldSpans.find((candidate) => candidate.field === 'shortName');
		assert.ok(span);
		const quoted = line.text.indexOf('"Items"');
		assert.strictEqual(span.startColumn, quoted + 2);
		assert.strictEqual(span.endColumn, quoted + 2 + 'Items'.length);
	});

	test('the flush order sends values first and renames deepest first', () => {
		const levels = new Map([
			['param', 4],
			['ref', 4],
			['parent', 2],
			['sibling', 3],
			['cousin', 3],
			['child', 4]
		]);
		const edits = [
			{ nodeId: 'parent', field: 'shortName' as const },
			{ nodeId: 'param', field: 'value' as const },
			{ nodeId: 'ref', field: 'definitionRef' as const },
			{ nodeId: 'sibling', field: 'shortName' as const },
			{ nodeId: 'cousin', field: 'shortName' as const },
			{ nodeId: 'child', field: 'shortName' as const }
		];
		const levelOf = (nodeId: string): number | undefined => levels.get(nodeId);
		const sorted = edits
			.slice()
			.sort((left, right) => compareEditFlushOrder(left, right, levelOf));
		assert.deepStrictEqual(
			sorted.map((edit) => edit.nodeId),
			['param', 'ref', 'child', 'sibling', 'cousin', 'parent'],
			'values keep insertion order, then renames deepest first and stable at equal depth'
		);
		const gone = [edits[0], edits[1]].sort((left, right) => compareEditFlushOrder(left, right, () => undefined));
		assert.deepStrictEqual(gone.map((edit) => edit.nodeId), ['param', 'parent'], 'a vanished row still sorts as a value/rename pair');
	});

	test('a rename re-keys the drafts addressed at the pre-rename id', () => {
		const oldId = 'container:P/Mod/BranchX#0';
		const newId = 'container:P/Mod/BranchX123456#0';
		assert.strictEqual(remapNodeId(oldId, oldId, newId), newId);
		assert.strictEqual(
			remapNodeId(`${oldId}/param:Note#0`, oldId, newId),
			`${newId}/param:Note#0`,
			'a parameter keeps its key under the renamed container'
		);
		assert.strictEqual(
			remapNodeId('container:P/Mod/BranchX/Child#0', oldId, newId),
			'container:P/Mod/BranchX123456/Child#0',
			'a nested container follows the renamed path segment'
		);
		assert.strictEqual(
			remapNodeId('container:P/Mod/BranchX/Child#0/ref:Next#0', oldId, newId),
			'container:P/Mod/BranchX123456/Child#0/ref:Next#0',
			'a nested reference follows the whole path'
		);
		assert.strictEqual(
			remapNodeId('container:P/Mod/BranchXY#0', oldId, newId),
			undefined,
			'a sibling sharing the prefix is not remapped'
		);
		assert.strictEqual(remapNodeId('container:P/Other#0', oldId, newId), undefined);
		assert.strictEqual(
			remapNodeId('container:P/Mod/BranchX/Child#0', oldId, 'container:P/Other#9'),
			'container:P/Other/Child#0',
			'the host pair is applied verbatim; the page never derives the new id'
		);
	});

	test('a rename intent outlives editResult and re-keys the post-flush draft', () => {
		const oldId = 'container:P/Mod/BranchX#0';
		const newId = 'container:P/Mod/BranchX123456#0';
		const intent: RenameIntent = { editId: 7, nodeId: oldId, shortName: 'BranchX123456' };
		const rowOf = (id: string): { kind: string; shortName?: string } | undefined => {
			if (id === oldId) {
				return { kind: 'container', shortName: 'BranchX' };
			}
			return id === newId ? { kind: 'container', shortName: 'BranchX123456' } : undefined;
		};

		// Flush -> editResult ok: the host pair is known but the old row is still the
		// only one the page knows, so the intent keeps the next flush deferred.
		const acknowledged: RenameIntent = { ...intent, nextNodeId: newId };
		const beforeScan = resolveRenameIntents([acknowledged], rowOf);
		assert.deepStrictEqual(beforeScan.resolved, []);
		assert.deepStrictEqual(beforeScan.kept.map((kept) => kept.editId), [7]);
		assert.deepStrictEqual(beforeScan.dropped, []);

		// The value typed after the first Ctrl+S is still keyed by the pre-rename id.
		const draftNodeId = `${oldId}/param:Note#0`;
		const pending = new Map([[draftKey(draftNodeId, 'value'), { nodeId: draftNodeId, field: 'value' as const }]]);
		const inflight = new Map([[9, { editId: 9, nodeId: draftNodeId, field: 'value' as const }]]);

		// The re-scan proves the new container: the draft is re-keyed and the intent
		// is resolved between the two ids.
		const afterScan = resolveRenameIntents([acknowledged], (id) => {
			return id === oldId ? undefined : id === newId ? { kind: 'container', shortName: 'BranchX123456' } : rowOf(id);
		});
		assert.deepStrictEqual(afterScan.resolved, [{ oldId, newId }]);
		assert.deepStrictEqual(afterScan.kept, []);
		assert.deepStrictEqual(afterScan.dropped, []);
		rekeyAfterRename(pending, inflight, afterScan.resolved);
		assert.deepStrictEqual([...pending.keys()], [draftKey(`${newId}/param:Note#0`, 'value')]);
		const moved = inflight.get(9);
		assert.ok(moved, 'the in-flight entry survives the rename');
		assert.strictEqual(moved.nodeId, `${newId}/param:Note#0`, 'the in-flight entry moves too');
	});

	test('a refusal after the rename document lands is recorded at the new id', () => {
		const oldId = 'container:P/Mod/BranchX#0';
		const newId = 'container:P/Mod/BranchX123456#0';
		// The page flushed a value draft under the pre-rename container, then the
		// rename document arrived and moved both maps to the host id. The refusal for
		// the in-flight value edit may arrive after that, so it must be keyed by the
		// new node id or the Details selection would target a dead one.
		const inflight = new Map([[11, { editId: 11, nodeId: `${oldId}/param:Note#0`, field: 'value' as const }]]);
		const moved = remapDraftNodeId(inflight.get(11)!, oldId, newId);
		assert.ok(moved);
		inflight.set(11, moved);
		const refused = inflight.get(11)!;
		assert.strictEqual(refused.nodeId, `${newId}/param:Note#0`);
		assert.strictEqual(
			draftKey(refused.nodeId, refused.field),
			draftKey(`${newId}/param:Note#0`, 'value'),
			'the refusal is recorded under the host id, not the pre-rename id'
		);
		assert.notStrictEqual(
			refused.nodeId,
			`${oldId}/param:Note#0`,
			'the dead id is never the Details target'
		);
	});

	test('a refused rename forgets its intent and leaves the old-row draft addressable', () => {
		const oldId = 'container:P/Mod/BranchX#0';
		const intents = new Map<number, RenameIntent>([
			[7, { editId: 7, nodeId: oldId, shortName: 'BranchX123456' }]
		]);
		intents.delete(7);
		assert.strictEqual(intents.size, 0, 'the refusal clears the intent');
		const plan = resolveRenameIntents(Array.from(intents.values()), (id) => {
			return id === oldId ? { kind: 'container', shortName: 'BranchX' } : undefined;
		});
		assert.deepStrictEqual(plan.kept, [], 'nothing is left to defer a flush');
		assert.deepStrictEqual(plan.resolved, [], 'no id is rewritten after a refusal');
		// The refused row is still present in the host, so the untouched draft keeps
		// its pre-rename id and the next flush addresses the row the host still knows.
		assert.strictEqual(plan.dropped.length, 0);
	});

	test('a rename whose host row vanished is dropped instead of predicted', () => {
		const oldId = 'container:P/Mod/BranchX#0';
		const plan = resolveRenameIntents(
			[{ editId: 3, nodeId: oldId, shortName: 'BranchX', nextNodeId: 'container:P/Mod/BranchX#1' }],
			() => undefined
		);
		assert.deepStrictEqual(plan.resolved, []);
		assert.deepStrictEqual(plan.kept, []);
		assert.deepStrictEqual(plan.dropped, [3], 'the page never invents the missing id');
	});

	test('nested rename intents resolve to a fixed point from the host pairs', () => {
		const parent = 'container:P/Mod/Outer#0';
		const child = 'container:P/Mod/Outer/Child#0';
		const newParent = 'container:P/Mod/Outer2#0';
		// The host planned the child against the pre-rename parent path, so the page
		// composes it with the parent pair instead of re-deriving the id.
		const plannedChild = 'container:P/Mod/Outer/Child2#0';
		const newChild = 'container:P/Mod/Outer2/Child2#0';
		const intents: RenameIntent[] = [
			{ editId: 2, nodeId: child, shortName: 'Child2', nextNodeId: plannedChild },
			{ editId: 1, nodeId: parent, shortName: 'Outer2', nextNodeId: newParent }
		];
		const rows = new Map([
			[newParent, { kind: 'container', shortName: 'Outer2' }],
			[newChild, { kind: 'container', shortName: 'Child2' }]
		]);
		const plan = resolveRenameIntents(intents, (id) => rows.get(id));
		assert.deepStrictEqual(
			new Map(plan.resolved.map((pair) => [pair.oldId, pair.newId])),
			new Map([
				[parent, newParent],
				[child, newChild]
			]),
			'the child composes with the parent before its candidate is looked up'
		);
		assert.deepStrictEqual(
			plan.resolved.map((pair) => pair.oldId),
			[child, parent],
			'the deepest id is rewritten first'
		);
		let draftId = `${child}/param:Note#0`;
		for (const pair of plan.resolved) {
			draftId = remapNodeId(draftId, pair.oldId, pair.newId) ?? draftId;
		}
		assert.strictEqual(draftId, `${newChild}/param:Note#0`, 'the child draft follows both renames');
		assert.deepStrictEqual(plan.kept, []);
		assert.deepStrictEqual(plan.dropped, []);
	});

	test('a whole-line repaint is attributed to the field it changed', () => {
		const document = buildSyntheticDocument([moduleRow(), containerRow(), textualParameterRow('hello updated')]);
		const line = document.lines[4];
		assert.strictEqual(
			fieldTextFromWholeLine(line.text, line.fieldSpans, '        Note = "hello"'),
			'hello',
			'undoing the repaint returns the previous raw value'
		);
		assert.strictEqual(
			fieldTextFromWholeLine(line.text, line.fieldSpans, '        Note = "generated performance row 1"'),
			'generated performance row 1',
			'an intermediate draft is not mistaken for syntax'
		);
		assert.strictEqual(
			fieldTextFromWholeLine('        Note = "say "hi""', buildSyntheticDocument([moduleRow(), containerRow(), textualParameterRow('say "hi"')]).lines[4].fieldSpans, '        Note = "say "hi" bye"'),
			'say "hi" bye',
			'a value that itself contains quotes keeps them'
		);
		assert.strictEqual(
			fieldTextFromWholeLine(line.text, line.fieldSpans, '        Xote = "hello"'),
			undefined,
			'a changed prefix is a syntax edit, not a field edit'
		);
		assert.strictEqual(
			fieldTextFromWholeLine(line.text, line.fieldSpans, '        Note = "hello'),
			undefined,
			'a lost suffix is a syntax edit'
		);
		assert.strictEqual(
			fieldTextFromWholeLine(line.text, [], '        Note = "hello"'),
			undefined,
			'a line without exactly one span has no field to attribute'
		);
	});

	test('maps Rust field offsets onto the rendered synthetic line', () => {
		const document = buildSyntheticDocument(rows(), { schema: '00048', packages: ['P.Preview'] });
		const containerLine = document.lines[5];
		assert.deepStrictEqual(
			searchRangeOnLine(containerLine, { field: 'label', start: 0, end: 5 }),
			{ startColumn: 5, endColumn: 10 },
			'the container label maps to the rendered label text'
		);
		assert.deepStrictEqual(
			searchRangeOnLine(containerLine, { field: 'meta', part: 0, start: 1, end: 6 }),
			{ startColumn: 12, endColumn: 17 },
			'the short name inside quotes maps inside the meta span'
		);
		assert.strictEqual(
			searchRangeOnLine(containerLine, { field: 'meta', start: 1, end: 6 }),
			undefined,
			'a meta match without its part index cannot slice another part'
		);
		assert.deepStrictEqual(
			searchRangeOnLine(document.lines[7], { field: 'value', start: 0, end: 1 }),
			{ startColumn: 17, endColumn: 18 },
			'the value maps after the label and separator'
		);
	});

	test('the per-side diff documents keep each side’s own shape', () => {
		const document = oneSidedDiffDocument();
		const perSide = buildDiffSyntheticDocuments(document);
		const left = perSide.left.text.split('\n');
		const right = perSide.right.text.split('\n');

		assert.ok(
			left.some((line) => line.includes('P.RemovedMod')),
			'the removed module renders only on the left'
		);
		assert.ok(
			!left.some((line) => line.includes('P.AddedMod')),
			'the left does not synthesize the added module'
		);
		assert.ok(
			right.some((line) => line.includes('P.AddedMod')),
			'the added module renders only on the right'
		);
		assert.ok(
			!right.some((line) => line.includes('P.RemovedMod')),
			'the right does not synthesize the removed module'
		);
		assert.strictEqual(perSide.leftLineKeys.length, left.length);
		assert.strictEqual(perSide.rightLineKeys.length, right.length);
		assert.strictEqual(
			perSide.left.rowLine.get('module:removed#0'),
			left.indexOf('module P.RemovedMod "RemovedMod"') + 1
		);
		assert.strictEqual(perSide.right.rowLine.has('module:removed#0'), false);
		assert.ok(perSide.left.foldingRanges.length > 0, 'the left keeps its folding ranges');
		assert.ok(perSide.right.foldingRanges.length > 0, 'the right keeps its folding ranges');
		assert.ok(
			perSide.left.text.endsWith('\n') && perSide.right.text.endsWith('\n'),
			'both diff documents keep the trailing newline the sticky-scope provider needs'
		);
		for (const [side, keys] of [
			[perSide.left, perSide.leftLineKeys],
			[perSide.right, perSide.rightLineKeys]
		] as const) {
			for (const range of side.foldingRanges) {
				const key = keys[range.startLine - 1];
				assert.ok(key, `fold start line ${range.startLine} has a row key`);
				assert.strictEqual(
					side.rowLine.get(key),
					range.startLine,
					`fold range for ${key} starts on its node line`
				);
			}
		}
	});

	test('a pure removal gives the two sides different line counts', () => {
		const full = oneSidedDiffDocument();
		const document: DiffDocument = {
			...full,
			rows: full.rows.filter((row) => row.left !== undefined)
		};
		const perSide = buildDiffSyntheticDocuments(document);
		const left = perSide.left.text.split('\n');
		const right = perSide.right.text.split('\n');

		assert.notStrictEqual(
			left.length,
			right.length,
			'per-side documents are not padded to a shared line count'
		);
		assert.ok(left.includes('module P.RemovedMod "RemovedMod"'));
		assert.ok(!right.some((line) => line.includes('P.RemovedMod')));
		assert.strictEqual(
			right.filter((line) => line.includes('module P.Shared')).length,
			1,
			'the shared module still renders once on the right'
		);
	});

	/**
	 * Three sibling containers. The middle one exists on the left only, so its
	 * removal sits between two containers that exist on both sides.
	 */
	function adjacentDiffDocument(): DiffDocument {
		const module = { ...moduleRow(), id: 'module:m#0', subtreeSize: 6 };
		const first: EcucRow = {
			...containerRow(),
			id: 'container:m#0/first#0',
			label: 'First',
			shortName: 'First',
			definitionRef: '/P/First',
			title: '/P/First',
			meta: [{ cls: 'short', text: '"First"', title: 'First' }]
		};
		const firstValue: EcucRow = {
			...parameterRow(),
			id: 'container:m#0/first#0/param:FirstValue#0',
			parentId: first.id,
			label: 'FirstValue'
		};
		const second: EcucRow = {
			...containerRow(),
			id: 'container:m#0/second#0',
			label: 'Second',
			shortName: 'Second',
			definitionRef: '/P/Second',
			title: '/P/Second',
			meta: [{ cls: 'short', text: '"Second"', title: 'Second' }]
		};
		const secondValue: EcucRow = {
			...parameterRow(),
			id: 'container:m#0/second#0/param:SecondValue#0',
			parentId: second.id,
			label: 'SecondValue'
		};
		const third: EcucRow = {
			...containerRow(),
			id: 'container:m#0/third#0',
			label: 'Third',
			shortName: 'Third',
			definitionRef: '/P/Third',
			title: '/P/Third',
			meta: [{ cls: 'short', text: '"Third"', title: 'Third' }]
		};
		const thirdValue: EcucRow = {
			...parameterRow(),
			id: 'container:m#0/third#0/param:ThirdValue#0',
			parentId: third.id,
			label: 'ThirdValue'
		};
		return {
			left: { name: 'left.arxml', path: 'left.arxml' },
			right: { name: 'right.arxml', path: 'right.arxml' },
			leftHeader: { packages: ['P.Preview'] },
			rightHeader: { packages: ['P.Preview'] },
			labels: ['left.arxml', 'right.arxml'],
			rows: [
				diffRow(module, 'unchanged', module.id),
				diffRow(first, 'unchanged', first.id),
				diffRow(firstValue, 'changed', firstValue.id),
				oneSidedDiffRow(second, 'removed', second.id, 'left'),
				oneSidedDiffRow(secondValue, 'removed', secondValue.id, 'left'),
				diffRow(third, 'unchanged', third.id),
				diffRow(thirdValue, 'unchanged', thirdValue.id)
			],
			summary: { changed: 1, added: 0, removed: 2, unchanged: 4, renamed: 0 },
			semanticSkipped: 0
		};
	}

	test('a sibling container boundary leaves one unchanged blank anchor for the line diff', () => {
		const perSide = buildDiffSyntheticDocuments(adjacentDiffDocument());
		const left = perSide.left.text.split('\n');
		const right = perSide.right.text.split('\n');

		const firstClose = left.indexOf('    }');
		const secondHeader = left.indexOf('    Second "Second"');
		assert.ok(firstClose >= 0, 'the first container renders');
		assert.ok(secondHeader > firstClose, 'the removed container follows the first');
		assert.deepStrictEqual(
			left.slice(firstClose + 1, secondHeader),
			[''],
			'the first and removed containers are separated by one blank anchor on the left'
		);

		const secondClose = left.indexOf('    }', secondHeader);
		const thirdHeader = left.indexOf('    Third "Third"');
		assert.ok(secondClose >= 0, 'the removed container closes');
		assert.ok(thirdHeader > secondClose, 'the third header follows the removed container');
		assert.deepStrictEqual(
			left.slice(secondClose + 1, thirdHeader),
			[''],
			'the removed container ends before the next header on the left'
		);

		const rightFirstClose = right.indexOf('    }');
		const rightThirdHeader = right.indexOf('    Third "Third"');
		assert.ok(rightFirstClose >= 0, 'the first container renders on the right');
		assert.ok(rightThirdHeader > rightFirstClose, 'the third header follows on the right');
		assert.deepStrictEqual(
			right.slice(rightFirstClose + 1, rightThirdHeader),
			['', ''],
			'the side without the removed container keeps a blank anchor on each side of the gap'
		);

		for (const [keys, lines] of [
			[perSide.leftLineKeys, left],
			[perSide.rightLineKeys, right]
		] as const) {
			lines.forEach((text, at) => {
				if (text === '') {
					assert.strictEqual(keys[at], undefined, 'a boundary blank belongs to no node');
				}
			});
		}
	});

	test('a paired container whose content becomes empty keeps a block on both sides', () => {
		const document = diffFixture(
			'semantic/emptied-parent.left.arxml',
			'semantic/emptied-parent.right.arxml'
		);
		const parentA = document.rows.find((row) => (row.left ?? row.right)?.label === 'ParentA');
		assert.ok(parentA, 'ParentA is a row');
		assert.strictEqual(parentA.status, 'unchanged', 'ParentA stays paired');
		assert.ok(
			document.rows.some((row) => row.status === 'removed' && row.left?.label === 'Moved'),
			'Moved is removed under ParentA'
		);
		assert.ok(
			document.rows.some((row) => row.status === 'added' && row.right?.label === 'Moved'),
			'Moved is added under ParentB'
		);

		const perSide = buildDiffSyntheticDocuments(document);
		const left = perSide.left.text.split('\n');
		const right = perSide.right.text.split('\n');

		const rightHeader = right.findIndex((line) => line.includes('ParentA "ParentA"'));
		assert.ok(rightHeader >= 0, 'the empty ParentA renders on the right');
		assert.ok(!right[rightHeader].includes('{ }'), 'the empty paired container is a block, not inline');
		assert.strictEqual(right[rightHeader + 1].trim(), '{');
		const rightClose = right.findIndex((line, at) => at > rightHeader && line.trim() === '}');
		assert.ok(rightClose > rightHeader, 'the empty ParentA block closes');
		assert.ok(
			!right.slice(rightHeader + 1, rightClose).some((line) => line.includes('Moved')),
			'the empty block has no child'
		);

		const leftHeader = left.findIndex((line) => line.includes('ParentA "ParentA"'));
		assert.ok(leftHeader >= 0, 'ParentA renders on the left');
		assert.strictEqual(left[leftHeader + 1].trim(), '{');
		assert.ok(left.some((line) => line.includes('Moved "Moved"')), 'the left keeps the moved child');

		const leftParentB = left.findIndex((line) => line.includes('ParentB "ParentB"'));
		assert.ok(leftParentB >= 0, 'the empty ParentB renders on the left');
		assert.ok(!left[leftParentB].includes('{ }'), 'the mirror empty parent is a block');
		assert.strictEqual(left[leftParentB + 1].trim(), '{');
		const leftBClose = left.findIndex((line, at) => at > leftParentB && line.trim() === '}');
		assert.ok(leftBClose > leftParentB, 'the empty ParentB block closes');
		assert.ok(
			!left.slice(leftParentB + 1, leftBClose).some((line) => line.includes('Moved')),
			'the mirror empty block has no child'
		);
	});


	test('unmatched sibling runs align by ordinal with nested padding and shared maps', () => {
		const leftModule = namedModule('module:left#0', 'P.Left', 'Left', 3);
		const leftContainer = namedContainer(
			'container:left#0',
			'module:left#0',
			'LeftItems',
			'LeftItems',
			2
		);
		const leftParam1 = namedParameter(
			'container:left#0/param:First#0',
			'container:left#0',
			'LeftFirst'
		);
		const leftParam2 = namedParameter(
			'container:left#0/param:Second#0',
			'container:left#0',
			'LeftSecond'
		);
		const rightModule = namedModule('module:right#0', 'P.Right', 'Right', 2);
		const rightContainer = namedContainer(
			'container:right#0',
			'module:right#0',
			'RightItems',
			'RightItems',
			1
		);
		const rightParam1 = namedParameter(
			'container:right#0/param:First#0',
			'container:right#0',
			'RightFirst'
		);
		const sharedModule = namedModule('module:shared#0', 'P.Shared', 'Shared', 0);
		const document: DiffDocument = {
			left: { name: 'left.arxml', path: 'left.arxml' },
			right: { name: 'right.arxml', path: 'right.arxml' },
			leftHeader: { packages: ['P.Preview'] },
			rightHeader: { packages: ['P.Preview'] },
			labels: ['left.arxml', 'right.arxml'],
			rows: [
				oneSidedDiffRow(leftModule, 'removed', leftModule.id, 'left'),
				oneSidedDiffRow(leftContainer, 'removed', leftContainer.id, 'left'),
				oneSidedDiffRow(leftParam1, 'removed', leftParam1.id, 'left'),
				oneSidedDiffRow(leftParam2, 'removed', leftParam2.id, 'left'),
				oneSidedDiffRow(rightModule, 'added', rightModule.id, 'right'),
				oneSidedDiffRow(rightContainer, 'added', rightContainer.id, 'right'),
				oneSidedDiffRow(rightParam1, 'added', rightParam1.id, 'right'),
				diffRow(sharedModule, 'unchanged', sharedModule.id)
			],
			summary: { changed: 0, added: 3, removed: 4, unchanged: 1, renamed: 0 },
			semanticSkipped: 0
		};
		const before = document.rows.map((row) => ({
			key: row.key,
			status: row.status,
			left: row.left?.label,
			right: row.right?.label
		}));

		const perSide = buildDiffSyntheticDocuments(document);
		const left = perSide.left.text.split('\n');
		const right = perSide.right.text.split('\n');

		assert.deepStrictEqual(
			document.rows.map((row) => ({
				key: row.key,
				status: row.status,
				left: row.left?.label,
				right: row.right?.label
			})),
			before,
			'the synthetic build does not mutate row keys, statuses or cells'
		);
		assert.strictEqual(perSide.leftLineKeys.length, left.length);
		assert.strictEqual(perSide.rightLineKeys.length, right.length);

		const leftModuleLine = left.findIndex((line) => line.includes('module P.Left "Left"'));
		const rightModuleLine = right.findIndex((line) => line.includes('module P.Right "Right"'));
		assert.ok(leftModuleLine >= 0 && rightModuleLine >= 0, 'both module headers render');
		assert.strictEqual(leftModuleLine, rightModuleLine, 'the unmatched modules share a visual band');

		const leftContainerLine = left.findIndex((line) => line.includes('LeftItems "LeftItems"'));
		const rightContainerLine = right.findIndex((line) => line.includes('RightItems "RightItems"'));
		assert.strictEqual(leftContainerLine, rightContainerLine, 'the nested containers align');

		const leftParam1Line = left.findIndex((line) => line.includes('LeftFirst'));
		const rightParam1Line = right.findIndex((line) => line.includes('RightFirst'));
		assert.ok(leftParam1Line > leftContainerLine && rightParam1Line > rightContainerLine);
		assert.strictEqual(leftParam1Line, rightParam1Line, 'ordinal child 1 aligns across the pair');

		const leftParam2Line = left.findIndex((line) => line.includes('LeftSecond'));
		assert.ok(leftParam2Line > leftParam1Line, 'the extra left child keeps its line');
		assert.strictEqual(right[leftParam2Line], '', 'the shorter side is blank padded');
		assert.strictEqual(perSide.rightLineKeys[leftParam2Line], undefined, 'the pad carries no row key');
		assert.strictEqual(perSide.leftLineKeys[leftParam2Line], leftParam2.id);

		assert.strictEqual(perSide.left.rowLine.get(leftModule.id), leftModuleLine + 1);
		assert.strictEqual(perSide.right.rowLine.get(rightModule.id), rightModuleLine + 1);
		assert.strictEqual(perSide.left.rowLine.get(leftContainer.id), leftContainerLine + 1);
		assert.strictEqual(perSide.right.rowLine.get(rightContainer.id), rightContainerLine + 1);
		assert.strictEqual(perSide.left.rowLine.has(rightParam1.id), false);
		assert.strictEqual(perSide.right.rowLine.has(leftParam2.id), false);

		const sharedLeft = left.findIndex((line) => line.includes('module P.Shared "Shared"'));
		const sharedRight = right.findIndex((line) => line.includes('module P.Shared "Shared"'));
		assert.strictEqual(sharedLeft, sharedRight, 'a later paired row stays line-aligned after padding');
		assert.strictEqual(perSide.left.rowLine.get(sharedModule.id), sharedLeft + 1);
		assert.strictEqual(perSide.right.rowLine.get(sharedModule.id), sharedRight + 1);

		for (const side of [perSide.left, perSide.right]) {
			assert.ok(
				side.foldingRanges.some((range) => range.startLine === perSide.left.rowLine.get(leftModule.id)),
				'module folding starts at the aligned header'
			);
			assert.ok(
				side.foldingRanges.some((range) => range.startLine === perSide.right.rowLine.get(rightModule.id)),
				'module folding starts at the right aligned header'
			);
			assert.ok(
				side.foldingRanges.some((range) => range.startLine === perSide.left.rowLine.get(leftContainer.id)),
				'container folding starts at the aligned header'
			);
		}
	});

	test('an excess subtree in a mixed run is blank padded only on the shorter side', () => {
		const target = namedModule('module:target#0', 'P.Target', 'Target', 0);
		const leftFirst = namedModule('module:left-a#0', 'P.LeftA', 'LeftA', 0);
		const rightFirst = namedModule('module:right-a#0', 'P.RightA', 'RightA', 0);
		const leftExtra = namedModule('module:left-b#0', 'P.LeftB', 'LeftB', 0);
		const document: DiffDocument = {
			left: { name: 'left.arxml', path: 'left.arxml' },
			right: { name: 'right.arxml', path: 'right.arxml' },
			leftHeader: { packages: ['P.Preview'] },
			rightHeader: { packages: ['P.Preview'] },
			labels: ['left.arxml', 'right.arxml'],
			rows: [
				oneSidedDiffRow(leftFirst, 'removed', leftFirst.id, 'left'),
				oneSidedDiffRow(rightFirst, 'added', rightFirst.id, 'right'),
				oneSidedDiffRow(leftExtra, 'removed', leftExtra.id, 'left'),
				diffRow(target, 'unchanged', target.id)
			],
			summary: { changed: 0, added: 1, removed: 2, unchanged: 1, renamed: 0 },
			semanticSkipped: 0
		};
		const perSide = buildDiffSyntheticDocuments(document);
		const left = perSide.left.text.split('\n');
		const right = perSide.right.text.split('\n');

		const leftA = left.findIndex((line) => line.includes('module P.LeftA "LeftA"'));
		const rightA = right.findIndex((line) => line.includes('module P.RightA "RightA"'));
		assert.strictEqual(leftA, rightA, 'the zipped pair starts on the same visual band');

		const leftB = left.findIndex((line) => line.includes('module P.LeftB "LeftB"'));
		assert.ok(leftB > leftA, 'the excess subtree follows the aligned pair');
		assert.strictEqual(right[leftB], '', 'the shorter side receives blank padding');
		assert.strictEqual(perSide.leftLineKeys[leftB], leftExtra.id);
		assert.strictEqual(perSide.rightLineKeys[leftB], undefined);

		const targetLeft = left.findIndex((line) => line.includes('module P.Target "Target"'));
		const targetRight = right.findIndex((line) => line.includes('module P.Target "Target"'));
		assert.strictEqual(targetLeft, targetRight, 'a later paired row remains aligned');
		assert.strictEqual(perSide.left.rowLine.get(target.id), targetLeft + 1);
		assert.strictEqual(perSide.right.rowLine.get(target.id), targetRight + 1);
	});

	test('unmatched rows under different paired parents are never paired across parents', () => {
		const parentA = namedModule('module:a#0', 'P.ParentA', 'ParentA', 1);
		const childA = namedContainer(
			'container:a#0/child#0',
			'module:a#0',
			'ChildA',
			'ChildA',
			0
		);
		const parentB = namedModule('module:b#0', 'P.ParentB', 'ParentB', 1);
		const childB = namedContainer(
			'container:b#0/child#0',
			'module:b#0',
			'ChildB',
			'ChildB',
			0
		);
		const document: DiffDocument = {
			left: { name: 'left.arxml', path: 'left.arxml' },
			right: { name: 'right.arxml', path: 'right.arxml' },
			leftHeader: { packages: ['P.Preview'] },
			rightHeader: { packages: ['P.Preview'] },
			labels: ['left.arxml', 'right.arxml'],
			rows: [
				diffRow(parentA, 'unchanged', parentA.id),
				oneSidedDiffRow(childA, 'removed', childA.id, 'left'),
				diffRow(parentB, 'unchanged', parentB.id),
				oneSidedDiffRow(childB, 'added', childB.id, 'right')
			],
			summary: { changed: 0, added: 1, removed: 1, unchanged: 2, renamed: 0 },
			semanticSkipped: 0
		};
		const perSide = buildDiffSyntheticDocuments(document);
		const left = perSide.left.text.split('\n');
		const right = perSide.right.text.split('\n');

		const leftChildA = left.findIndex((line) => line.includes('ChildA "ChildA"'));
		const rightChildB = right.findIndex((line) => line.includes('ChildB "ChildB"'));
		assert.ok(leftChildA >= 0, 'the left child renders on the left');
		assert.ok(rightChildB >= 0, 'the right child renders on the right');
		assert.strictEqual(perSide.leftLineKeys[leftChildA], childA.id);
		assert.strictEqual(perSide.rightLineKeys[rightChildB], childB.id);
		assert.notStrictEqual(perSide.rightLineKeys[leftChildA], childB.id);
		assert.notStrictEqual(perSide.leftLineKeys[rightChildB], childA.id);
		assert.ok(!right.some((line) => line.includes('ChildA')), 'the left child never appears on the right');
		assert.ok(!left.some((line) => line.includes('ChildB')), 'the right child never appears on the left');
	});

	test('a fixture diff keeps its summary and row keys after alignment', () => {
		const document = diffFixture('diff/left.arxml', 'diff/right.arxml');
		const summary = { ...document.summary };
		const keys = document.rows.map((row) => row.key);
		const perSide = buildDiffSyntheticDocuments(document);
		assert.deepStrictEqual(document.summary, summary);
		assert.deepStrictEqual(
			document.rows.map((row) => row.key),
			keys
		);
		for (const row of document.rows) {
			if (row.left !== undefined) {
				assert.ok(perSide.left.rowLine.has(row.key), `${row.key} has a left line`);
			}
			if (row.right !== undefined) {
				assert.ok(perSide.right.rowLine.has(row.key), `${row.key} has a right line`);
			}
		}
		assert.ok(perSide.leftLineKeys.every((key) => key === undefined || keys.includes(key)));
		assert.ok(perSide.rightLineKeys.every((key) => key === undefined || keys.includes(key)));
	});

	test('a diff row with no label colors its quoted short name as the node label', () => {
		const rowsModel = [{ ...moduleRow(), subtreeSize: 1 }, noLabelContainerRow()];
		const document: DiffDocument = {
			left: { name: 'left.arxml', path: 'left.arxml' },
			right: { name: 'right.arxml', path: 'right.arxml' },
			leftHeader: { packages: ['P.Preview'] },
			rightHeader: { packages: ['P.Preview'] },
			labels: ['left.arxml', 'right.arxml'],
			rows: [
				diffRow(rowsModel[0], 'unchanged', 'module:m#0'),
				diffRow(rowsModel[1], 'changed', 'container:m#0/c#1')
			],
			summary: { changed: 1, added: 0, removed: 0, unchanged: 1, renamed: 0 },
			semanticSkipped: 0
		};
		const perSide = buildDiffSyntheticDocuments(document);
		const line = perSide.left.text.split('\n')[2];
		assert.strictEqual(line, '     "EmptyDef" { }');
		assert.deepStrictEqual(tokenizeEcucLine(line), [
			{ start: 5, length: 10, type: 'type' },
			{ start: 16, length: 3, type: 'delimiter' }
		]);
	});
});
