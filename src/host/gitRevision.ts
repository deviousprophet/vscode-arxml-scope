/**
 * Git revision compare: resolve the file's repository and relative path, read
 * the file as Git stores it at a ref, and serve that text from a read-only
 * virtual document. The working file is never written and the Git side is never
 * saved.
 */

import { execFile } from 'child_process';
import * as path from 'path';
import { promisify } from 'util';
import * as vscode from 'vscode';
import {
	GIT_REVISION_SCHEME,
	gitRevisionLabel,
	gitRevisionPath,
	gitRevisionQuery,
	normalizeRepoPath,
	parseGitRevisionQuery
} from '../core/diff/gitRevision';

const execFileAsync = promisify(execFile);
const MAX_BUFFER = 64 * 1024 * 1024;

type GitRevisionErrorKind = 'git-unavailable' | 'no-repo' | 'invalid-ref' | 'missing-path';

/** A user-facing failure the command turns into one warning. */
export class GitRevisionError extends Error {
	constructor(
		message: string,
		readonly kind: GitRevisionErrorKind
	) {
		super(message);
		this.name = 'GitRevisionError';
	}
}

export interface GitRevisionContext {
	repoRoot: string;
	relativePath: string;
}

export interface GitRevisionPick extends vscode.QuickPickItem {
	/** The ref passed to Git; `HEAD`, a full ref name, or a commit hash. */
	ref: string;
	/** The short name shown in the pane label. */
	displayRef: string;
}

function errorHolder(error: unknown): Record<string, unknown> | undefined {
	if (typeof error !== 'object' || error === null) {
		return undefined;
	}
	return 'stderr' in error ? (error as Record<string, unknown>) : undefined;
}

function errorStderr(error: unknown): string {
	const holder = errorHolder(error);
	if (!holder) {
		return '';
	}
	return String(holder.stderr ?? '').trim();
}

function gitFailure(error: unknown): string {
	const stderr = errorStderr(error);
	if (stderr !== '') {
		return stderr;
	}
	return error instanceof Error ? error.message : String(error);
}

function isMissingGit(error: unknown): boolean {
	return Boolean(error && typeof error === 'object' && 'code' in error && (error as { code?: unknown }).code === 'ENOENT');
}

async function git(repoRoot: string, args: readonly string[]): Promise<string> {
	const { stdout } = await execFileAsync('git', ['-C', repoRoot, ...args], {
		encoding: 'utf8',
		maxBuffer: MAX_BUFFER,
		windowsHide: true
	});
	return stdout;
}

function isOutsideRepository(relative: string): boolean {
	if (relative === '' || relative === '..') {
		return true;
	}
	if (relative.startsWith(`..${path.sep}`)) {
		return true;
	}
	return path.isAbsolute(relative);
}

/** The path relative to `repoRoot`, or `undefined` when it is outside it. */
export function repoRelativePath(repoRoot: string, filePath: string): string | undefined {
	const relative = path.relative(repoRoot, filePath);
	return isOutsideRepository(relative) ? undefined : normalizeRepoPath(relative);
}

function isParentReference(normalized: string): boolean {
	return normalized === '..' || normalized.startsWith('../') || normalized.includes('/../');
}

function isUnsafeRelativePath(normalized: string): boolean {
	return normalized === '' || normalized.startsWith('/') || isParentReference(normalized);
}

function safeRelativePath(relativePath: string): string {
	const normalized = relativePath.replace(/\\/g, '/');
	if (isUnsafeRelativePath(normalized)) {
		throw new GitRevisionError('The file path is outside the Git repository.', 'no-repo');
	}
	return normalized;
}

/** The repository root and repository-relative path for an open file. */
export async function resolveGitContext(filePath: string): Promise<GitRevisionContext> {
	let repoRoot: string;
	try {
		repoRoot = (await git(path.dirname(filePath), ['rev-parse', '--show-toplevel'])).trim();
	} catch (error) {
		if (isMissingGit(error)) {
			throw new GitRevisionError('Git is not available on PATH, so the revision compare cannot run.', 'git-unavailable');
		}
		throw new GitRevisionError(`"${path.basename(filePath)}" is not inside a Git repository.`, 'no-repo');
	}
	const relativePath = repoRelativePath(repoRoot, filePath);
	if (relativePath === undefined) {
		throw new GitRevisionError(`"${path.basename(filePath)}" is outside the repository at ${repoRoot}.`, 'no-repo');
	}
	return { repoRoot, relativePath };
}

async function assertCommit(repoRoot: string, ref: string): Promise<void> {
	try {
		await git(repoRoot, ['rev-parse', '--verify', `${ref}^{commit}`]);
	} catch {
		throw new GitRevisionError(`"${ref}" is not a valid Git revision.`, 'invalid-ref');
	}
}

/** Confirms the file exists at the ref without loading the whole blob. */
export async function assertGitRevisionFile(repoRoot: string, ref: string, relativePath: string): Promise<void> {
	await assertCommit(repoRoot, ref);
	const relative = safeRelativePath(relativePath);
	try {
		await git(repoRoot, ['cat-file', '-e', `${ref}:${relative}`]);
	} catch {
		throw new GitRevisionError(`"${relative}" does not exist at ${ref}.`, 'missing-path');
	}
}

/** The file text exactly as the ref stores it. */
async function readGitFile(repoRoot: string, ref: string, relativePath: string): Promise<string> {
	await assertCommit(repoRoot, ref);
	const relative = safeRelativePath(relativePath);
	try {
		return await git(repoRoot, ['show', `${ref}:${relative}`]);
	} catch {
		throw new GitRevisionError(`"${relative}" does not exist at ${ref}.`, 'missing-path');
	}
}

/** The virtual document that serves `relativePath` at `ref` from `repoRoot`. */
export function gitRevisionUri(repoRoot: string, ref: string, relativePath: string): vscode.Uri {
	return vscode.Uri.from({
		scheme: GIT_REVISION_SCHEME,
		path: gitRevisionPath(relativePath),
		query: gitRevisionQuery(repoRoot, ref)
	});
}

/** The pane label for a revision pick. */
export function revisionPaneLabel(pick: GitRevisionPick, relativePath: string): string {
	return gitRevisionLabel(pick.displayRef, relativePath);
}

async function gitOrEmpty(repoRoot: string, args: readonly string[]): Promise<string> {
	try {
		return await git(repoRoot, args);
	} catch {
		return '';
	}
}

function refPicks(refs: string): GitRevisionPick[] {
	return refs.split('\n').flatMap((line) => {
		const [full, short] = line.split('\t');
		if (!full || !short) {
			return [];
		}
		return [
			{
				label: short,
				description: full.startsWith('refs/heads/') ? 'Branch' : 'Tag',
				ref: full,
				displayRef: short
			}
		];
	});
}

function commitPicks(log: string): GitRevisionPick[] {
	return log.split('\n').flatMap((line) => {
		const [hash, short, subject] = line.split('\t');
		if (!hash || !short) {
			return [];
		}
		return [{ label: `${short} ${subject ?? ''}`.trim(), description: 'Commit', ref: hash, displayRef: short }];
	});
}

/** HEAD, every local branch and tag, then recent commits, with short labels. */
export async function listGitRevisions(repoRoot: string): Promise<GitRevisionPick[]> {
	const head: GitRevisionPick = { label: 'HEAD', description: 'Current commit', ref: 'HEAD', displayRef: 'HEAD' };
	const refs = await gitOrEmpty(repoRoot, [
		'for-each-ref',
		'--format=%(refname)%09%(refname:short)',
		'refs/heads',
		'refs/tags'
	]);
	const log = await gitOrEmpty(repoRoot, ['log', '-n', '20', '--format=%H%x09%h%x09%s']);
	return [head, ...refPicks(refs), ...commitPicks(log)];
}

/** Serves `arxml-git:` documents; the provider never writes anything. */
export class GitRevisionContentProvider implements vscode.TextDocumentContentProvider {
	static readonly scheme = GIT_REVISION_SCHEME;

	async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
		const location = parseGitRevisionQuery(uri.query);
		if (!location) {
			throw new Error('The Git revision document URI is malformed.');
		}
		const relativePath = uri.path.replace(/^\/+/, '');
		try {
			return await readGitFile(location.repo, location.ref, relativePath);
		} catch (error) {
			throw new Error(error instanceof GitRevisionError ? error.message : `Cannot read the Git revision: ${gitFailure(error)}`);
		}
	}
}
