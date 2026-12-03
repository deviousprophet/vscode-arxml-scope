/**
 * Host side of the two-folder compare: recursively collect `.arxml` files and
 * hash their bytes so identical relative paths can be reported as unchanged.
 */

import { createHash } from 'crypto';
import { readdir, readFile } from 'fs/promises';
import type { Dirent } from 'fs';
import * as path from 'path';
import type { FolderSideEntry } from '../core/diff/folderCompare';

const SKIPPED_DIRECTORIES = new Set(['.git', 'node_modules']);

function contentHash(content: Buffer): string {
	return createHash('sha256').update(content).digest('hex');
}

function isTraversableDirectory(dirent: Dirent): boolean {
	return dirent.isDirectory() && !SKIPPED_DIRECTORIES.has(dirent.name);
}

function isArxmlFile(dirent: Dirent): boolean {
	return dirent.isFile() && dirent.name.toLowerCase().endsWith('.arxml');
}

async function arxmlEntry(root: string, fullPath: string): Promise<FolderSideEntry> {
	return {
		relativePath: path.relative(root, fullPath).replace(/\\/g, '/'),
		hash: contentHash(await readFile(fullPath))
	};
}

/** Every `.arxml` file under `root`, keyed by folder-relative path. */
export async function scanArxmlFolder(root: string): Promise<FolderSideEntry[]> {
	const entries: FolderSideEntry[] = [];
	const walk = async (directory: string): Promise<void> => {
		const dirents = await readdir(directory, { withFileTypes: true });
		for (const dirent of dirents) {
			const fullPath = path.join(directory, dirent.name);
			if (isTraversableDirectory(dirent)) {
				await walk(fullPath);
				continue;
			}
			if (isArxmlFile(dirent)) {
				entries.push(await arxmlEntry(root, fullPath));
			}
		}
	};
	await walk(root);
	return entries;
}
