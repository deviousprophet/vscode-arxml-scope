/**
 * The ARXML Scope submenu keeps the open action at the top and puts compare
 * actions in their own section. "Reveal in ECUC Editor" is retired.
 */
import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

import { repoRoot } from './testUtils';

interface MenuItem {
	command?: string;
	submenu?: string;
	when?: string;
	group?: string;
}

interface Manifest {
	contributes?: {
		submenus?: Array<{ id: string; label: string }>;
		menus?: Record<string, MenuItem[]>;
	};
}

const SUBMENU_ID = 'arxmlScope.actions';
const SUBMENU_LABEL = 'ARXML Scope';
const OPEN_COMMAND = 'vscode-arxml-scope.openEcucEditor';
const REVEAL_COMMAND = 'vscode-arxml-scope.revealInEcucEditor';
const DIFF_COMMANDS = [
	'vscode-arxml-scope.selectAsFirst',
	'vscode-arxml-scope.compareToStaged',
	'vscode-arxml-scope.compareSelected',
	'vscode-arxml-scope.compareWithRevision'
];
const VIEW_TYPE = 'vscode-arxml-scope.ecucEditor';

function readManifest(): Manifest {
	return JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as Manifest;
}

function itemsOf(manifest: Manifest, menuId: string): MenuItem[] {
	return manifest.contributes?.menus?.[menuId] ?? [];
}

suite('editor context menus', () => {
	test('one ARXML Scope submenu is contributed', () => {
		const submenus = readManifest().contributes?.submenus ?? [];
		assert.deepStrictEqual(submenus.filter((entry) => entry.label === SUBMENU_LABEL), [
			{ id: SUBMENU_ID, label: SUBMENU_LABEL }
		]);
	});

	test('open stays in its own top section and compare in a second section', () => {
		const items = itemsOf(readManifest(), SUBMENU_ID);
		const open = items.find((item) => item.command === OPEN_COMMAND);
		assert.ok(open, 'openEcucEditor is in the submenu');
		assert.strictEqual(open!.group, '1_open@1');
		assert.strictEqual(open!.when, 'resourceExtname == .arxml');
		for (const command of DIFF_COMMANDS) {
			const item = items.find((entry) => entry.command === command);
			assert.ok(item, `${command} is in the submenu`);
			assert.strictEqual(item!.group, '2_compare@1', `${command} is in the compare section`);
		}
		assert.ok(
			!items.some((item) => item.command === REVEAL_COMMAND),
			'revealInEcucEditor is retired'
		);
	});

	test('editor/context contributes the submenu, not flat commands', () => {
		const items = itemsOf(readManifest(), 'editor/context');
		const submenu = items.find((item) => item.submenu === SUBMENU_ID);
		assert.ok(submenu, 'editor/context has the ARXML Scope submenu');
		assert.strictEqual(
			submenu!.when,
			`resourceExtname == .arxml && activeCustomEditorId != '${VIEW_TYPE}'`,
			'the submenu is limited to .arxml text editors'
		);
		assert.deepStrictEqual(items.filter((item) => item.command === OPEN_COMMAND), [], 'no flat open entry');
	});

	test('explorer/context contributes the submenu', () => {
		const items = itemsOf(readManifest(), 'explorer/context');
		const submenu = items.find((item) => item.submenu === SUBMENU_ID);
		assert.ok(submenu, 'explorer/context has the ARXML Scope submenu');
		assert.strictEqual(submenu!.when, 'resourceExtname == .arxml', 'the submenu stays limited to .arxml');
	});

	test('the submenu targets registered commands and the retired reveal is gone', async () => {
		const commands = await vscode.commands.getCommands(true);
		for (const id of [OPEN_COMMAND, ...DIFF_COMMANDS]) {
			assert.ok(commands.includes(id), `${id} is registered`);
		}
		assert.ok(!commands.includes(REVEAL_COMMAND), 'revealInEcucEditor is not registered');
	});
});
