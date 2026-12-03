/**
 * Serialization for the diff export command. Both formats carry the same shape:
 * the two file labels, the summary and every row that is not unchanged. The
 * caller owns the save dialog; this module only produces text.
 */

import { compareTitle, diffCellValue } from './diffModel';
import type { DiffCell, DiffDocument, DiffRow, DiffSummary } from './diffModel';

interface ExportCell {
	kind: DiffCell['kind'];
	label: string;
	shortName?: string;
	value: string;
}

interface ExportChange {
	field: string;
	left: string;
	right: string;
	renameImplied?: boolean;
}

interface ExportRow {
	status: DiffRow['status'];
	kind: DiffCell['kind'];
	label: string;
	left: ExportCell | null;
	right: ExportCell | null;
	changes: ExportChange[];
}

interface ExportDocument {
	left: DiffDocument['left'];
	right: DiffDocument['right'];
	summary: DiffSummary;
	changedRows: ExportRow[];
}

/** Every row the comparison reports as added, removed or changed. */
function changedDiffRows(document: DiffDocument): DiffRow[] {
	return document.rows.filter((row) => row.status !== 'unchanged');
}

/** The text a row shows for one side; the same precedence the page uses. */
function cellValue(cell: DiffCell): string {
	return diffCellValue(cell) ?? cell.label;
}

function exportCell(cell: DiffCell | undefined): ExportCell | null {
	if (!cell) {
		return null;
	}
	const value: ExportCell = { kind: cell.kind, label: cell.label, value: cellValue(cell) };
	if (cell.shortName !== undefined) {
		value.shortName = cell.shortName;
	}
	return value;
}

function exportChange(change: DiffRow['changes'][number]): ExportChange {
	const exported: ExportChange = { field: change.field, left: change.left, right: change.right };
	return change.renameImplied ? { ...exported, renameImplied: true } : exported;
}

function rowCell(row: DiffRow): DiffCell | undefined {
	return row.left ?? row.right;
}

function rowKind(cell: DiffCell | undefined): ExportRow['kind'] {
	return cell?.kind ?? 'container';
}

function rowLabel(cell: DiffCell | undefined): string {
	return cell?.label ?? '';
}

function exportRow(row: DiffRow): ExportRow {
	const cell = rowCell(row);
	return {
		status: row.status,
		kind: rowKind(cell),
		label: rowLabel(cell),
		left: exportCell(row.left),
		right: exportCell(row.right),
		changes: row.changes.map(exportChange)
	};
}

/** The complete export payload before JSON encoding. */
function exportDiffData(document: DiffDocument): ExportDocument {
	return {
		left: document.left,
		right: document.right,
		summary: document.summary,
		changedRows: changedDiffRows(document).map(exportRow)
	};
}

/** JSON with two-space indentation and a trailing newline. */
export function exportDiffJson(document: DiffDocument): string {
	return `${JSON.stringify(exportDiffData(document), null, 2)}\n`;
}

function escapeMarkdown(text: string): string {
	return text.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>');
}

function summaryTable(summary: DiffSummary): string {
	return [
		'| Added | Removed | Changed | Renamed | Unchanged |',
		'| ---: | ---: | ---: | ---: | ---: |',
		`| ${summary.added} | ${summary.removed} | ${summary.changed} | ${summary.renamed} | ${summary.unchanged} |`
	].join('\n');
}

function tableCellValue(cell: ExportRow['left']): string {
	return escapeMarkdown(cell?.value ?? '');
}

function fieldText(row: ExportRow): string {
	const fields = row.changes
		.map((change) => `${change.field}: ${change.left} → ${change.right}`)
		.join('<br>');
	return escapeMarkdown(fields);
}

function changedRowsTable(rows: readonly ExportRow[]): string {
	if (rows.length === 0) {
		return 'No changed rows.';
	}
	const header = '| Status | Kind | Label | Left | Right | Fields |';
	const rule = '| --- | --- | --- | --- | --- | --- |';
	const body = rows.map(
		(row) =>
			`| ${row.status} | ${row.kind} | ${escapeMarkdown(row.label)} | ${tableCellValue(row.left)} | ${tableCellValue(
				row.right
			)} | ${fieldText(row)} |`
	);
	return [header, rule, ...body].join('\n');
}

/** Markdown with the title, both labels, the summary and the changed rows. */
export function exportDiffMarkdown(document: DiffDocument): string {
	const data = exportDiffData(document);
	return [
		`# Diff: ${compareTitle(document.left, document.right)}`,
		'',
		`- Left: \`${document.left.path}\``,
		`- Right: \`${document.right.path}\``,
		'',
		'## Summary',
		'',
		summaryTable(data.summary),
		'',
		'## Changed rows',
		'',
		changedRowsTable(data.changedRows),
		''
	].join('\n');
}
