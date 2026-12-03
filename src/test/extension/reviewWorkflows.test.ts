/**
 * Review workflows: the pure ref/path mapping, folder pairing and export
 * serialization that the Git revision, folder compare and export commands use.
 */

import * as assert from 'assert';
import * as path from 'path';
import { exportDiffJson, exportDiffMarkdown } from '../../core/diff/diffExport';
import { folderPairCounts, pairFolderEntries } from '../../core/diff/folderCompare';
import {
	gitRevisionLabel,
	gitRevisionPath,
	gitRevisionQuery,
	parseGitRevisionQuery,
	repoRelativePath
} from '../../core/diff/gitRevision';
import type { DiffCell, DiffDocument, DiffRow } from '../../core/diff/diffModel';
import { gitRevisionUri } from '../../host/gitRevision';

function cell(label: string, shownValue: string): DiffCell {
	return {
		kind: 'parameter',
		label,
		definitionRef: 'ECUC/Param',
		shownValue,
		meta: [],
		range: { start: 0, end: 1 }
	};
}

function cellName(...cells: (DiffCell | undefined)[]): string {
	return cells.find((candidate) => candidate !== undefined)?.label ?? '';
}

function cellValue(cell: DiffCell | undefined): string {
	return cell?.shownValue ?? '';
}

function rowChanges(
	status: DiffRow['status'],
	left: DiffCell | undefined,
	right: DiffCell | undefined
): DiffRow['changes'] {
	if (status !== 'changed') {
		return [];
	}
	return [{ field: 'value', left: cellValue(left), right: cellValue(right) }];
}

function row(status: DiffRow['status'], left: DiffCell | undefined, right: DiffCell | undefined): DiffRow {
	return {
		key: `${status}:${cellName(left, right)}`,
		parentKey: null,
		level: 0,
		posinset: 1,
		setsize: 1,
		kind: 'parameter',
		hasChildren: false,
		subtreeSize: 0,
		status,
		left,
		right,
		changes: rowChanges(status, left, right),
		haystack: `${cellValue(left)} ${cellValue(right)}`
	};
}

function sampleDocument(): DiffDocument {
	const rows = [
		row('unchanged', cell('UnchangedParam', 'same'), cell('UnchangedParam', 'same')),
		row('changed', cell('ChangedParam', '1'), cell('ChangedParam', '2')),
		row('added', undefined, cell('AddedParam', '3'))
	];
	return {
		left: { name: 'left.arxml', path: 'C:/repo/left.arxml' },
		right: { name: 'right.arxml', path: 'C:/repo/right.arxml' },
		leftHeader: { packages: [] },
		rightHeader: { packages: [] },
		labels: ['left.arxml', 'right.arxml'],
		rows,
		summary: { changed: 1, added: 1, removed: 0, unchanged: 1, renamed: 0 },
		semanticSkipped: 0
	};
}

suite('review workflows — Git revision mapping', () => {
	test('the virtual path keeps the repository-relative .arxml path', () => {
		assert.strictEqual(gitRevisionPath('src\\nested\\a b.arxml'), '/src/nested/a b.arxml');
		assert.ok(gitRevisionPath('src/a.arxml').endsWith('.arxml'));
	});

	test('the repo and ref survive the query round trip', () => {
		const query = gitRevisionQuery('C:\\repo fold', 'refs/heads/feature/x');
		assert.deepStrictEqual(parseGitRevisionQuery(query), {
			repo: 'C:\\repo fold',
			ref: 'refs/heads/feature/x'
		});
		assert.strictEqual(parseGitRevisionQuery(''), undefined);
	});

	test('the pane label is ref:path', () => {
		assert.strictEqual(gitRevisionLabel('release/1.0', 'src\\a.arxml'), 'release/1.0:src/a.arxml');
	});

	test('a repository-relative path is rejected outside the repository', () => {
		const root = path.resolve('repo');
		assert.strictEqual(repoRelativePath(root, path.join(root, 'src', 'a.arxml')), 'src/a.arxml');
		assert.strictEqual(repoRelativePath(root, path.join(root, '..', 'outside.arxml')), undefined);
		assert.strictEqual(repoRelativePath(root, root), undefined);
	});

	test('the virtual URI keeps the scheme, ref and .arxml extension', () => {
		const uri = gitRevisionUri('C:\\repo', 'refs/tags/v1', 'src/a.arxml');
		assert.strictEqual(uri.scheme, 'arxml-git');
		assert.ok(uri.fsPath.endsWith('.arxml'));
		assert.deepStrictEqual(parseGitRevisionQuery(uri.query), { repo: 'C:\\repo', ref: 'refs/tags/v1' });
	});
});

suite('review workflows — folder pairing', () => {
	test('pairs by relative path and counts changed, added, removed and unchanged', () => {
		const pairs = pairFolderEntries(
			[
				{ relativePath: 'a.arxml', hash: 'one' },
				{ relativePath: 'b.arxml', hash: 'two' },
				{ relativePath: 'd.arxml', hash: 'four' }
			],
			[
				{ relativePath: 'a.arxml', hash: 'one' },
				{ relativePath: 'b.arxml', hash: 'changed' },
				{ relativePath: 'c.arxml', hash: 'three' }
			]
		);
		const byPath = new Map(pairs.map((pair) => [pair.relativePath, pair.status]));
		assert.deepStrictEqual(byPath, new Map([
			['a.arxml', 'unchanged'],
			['b.arxml', 'changed'],
			['c.arxml', 'added'],
			['d.arxml', 'removed']
		]));
		assert.deepStrictEqual(folderPairCounts(pairs), {
			changed: 1,
			added: 1,
			removed: 1,
			unchanged: 1,
			total: 4
		});
	});

	test('an empty pair list has zero counts', () => {
		assert.deepStrictEqual(folderPairCounts([]), {
			changed: 0,
			added: 0,
			removed: 0,
			unchanged: 0,
			total: 0
		});
	});
});

suite('review workflows — diff export', () => {
	test('JSON carries the summary and only the changed rows', () => {
		const parsed = JSON.parse(exportDiffJson(sampleDocument())) as {
			summary: { changed: number };
			changedRows: Array<{ status: string; label: string; left: { value: string } | null }>;
		};
		assert.strictEqual(parsed.summary.changed, 1);
		assert.deepStrictEqual(parsed.changedRows.map((entry) => entry.status), ['changed', 'added']);
		assert.strictEqual(parsed.changedRows[0]?.label, 'ChangedParam');
		assert.strictEqual(parsed.changedRows[0]?.left?.value, '1');
		assert.strictEqual(parsed.changedRows[1]?.left, null);
	});

	test('Markdown lists the summary and the changed rows, not unchanged ones', () => {
		const markdown = exportDiffMarkdown(sampleDocument());
		assert.ok(markdown.includes('# Diff:'));
		assert.ok(markdown.includes('| 1 | 0 | 1 | 0 | 1 |'));
		assert.ok(markdown.includes('ChangedParam'));
		assert.ok(markdown.includes('AddedParam'));
		assert.ok(!markdown.includes('UnchangedParam'));
		assert.ok(markdown.includes('value: 1 → 2'));
	});
});
