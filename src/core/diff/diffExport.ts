/**
 * Serialization for the diff export command. Both formats carry the same shape:
 * the two file labels, the summary and every row that is not unchanged. The
 * caller owns the save dialog; this module only produces text.
 */

import { compareTitle } from './diffModel';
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
export function changedDiffRows(document: DiffDocument): DiffRow[] {
	return document.rows.filter((row) => row.status !== 'unchanged');
}

/** The text a row shows for one side; the same precedence the page uses. */
function cellValue(cell: DiffCell): string {
	return cell.shownValue ?? cell.target ?? cell.label;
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

function exportRow(row: DiffRow): ExportRow {
	const cell = row.left ?? row.right;
	return {
		status: row.status,
		kind: cell?.kind ?? 'container',
		label: cell?.label ?? '',
		left: exportCell(row.left),
		right: exportCell(row.right),
		changes: row.changes.map((change) => {
			const exported: ExportChange = { field: change.field, left: change.left, right: change.right };
			if (change.renameImplied) {
				exported.renameImplied = true;
			}
			return exported;
		})
	};
}

/** The complete export payload before JSON encoding. */
export function exportDiffData(document: DiffDocument): ExportDocument {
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

function changedRowsTable(rows: readonly ExportRow[]): string {
	if (rows.length === 0) {
		return 'No changed rows.';
	}
	const header = '| Status | Kind | Label | Left | Right | Fields |';
	const rule = '| --- | --- | --- | --- | --- | --- |';
	const body = rows.map((row) => {
		const fields = row.changes
			.map((change) => `${change.field}: ${change.left} → ${change.right}`)
			.join('<br>');
		return `| ${row.status} | ${row.kind} | ${escapeMarkdown(row.label)} | ${escapeMarkdown(
			row.left?.value ?? ''
		)} | ${escapeMarkdown(row.right?.value ?? '')} | ${escapeMarkdown(fields)} |`;
	});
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
