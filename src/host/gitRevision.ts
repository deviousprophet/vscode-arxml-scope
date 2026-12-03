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
	parseGitRevisionQuery,
	repoRelativePath
} from '../core/diff/gitRevision';

const execFileAsync = promisify(execFile);
const MAX_BUFFER = 64 * 1024 * 1024;

export type GitRevisionErrorKind = 'git-unavailable' | 'no-repo' | 'invalid-ref' | 'missing-path';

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

function gitFailure(error: unknown): string {
	if (error && typeof error === 'object' && 'stderr' in error) {
		const stderr = String((error as { stderr?: unknown }).stderr ?? '').trim();
		if (stderr !== '') {
			return stderr;
		}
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

function safeRelativePath(relativePath: string): string {
	const normalized = relativePath.replace(/\\/g, '/');
	if (normalized === '' || normalized === '..' || normalized.startsWith('/') || normalized.startsWith('../') || normalized.includes('/../')) {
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
export async function readGitFile(repoRoot: string, ref: string, relativePath: string): Promise<string> {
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

/** HEAD, every local branch and tag, then recent commits, with short labels. */
export async function listGitRevisions(repoRoot: string): Promise<GitRevisionPick[]> {
	const picks: GitRevisionPick[] = [{ label: 'HEAD', description: 'Current commit', ref: 'HEAD', displayRef: 'HEAD' }];
	let refs = '';
	try {
		refs = await git(repoRoot, ['for-each-ref', '--format=%(refname)%09%(refname:short)', 'refs/heads', 'refs/tags']);
	} catch {
		// An empty repository has no refs; HEAD is still offered and reports clearly.
		refs = '';
	}
	for (const line of refs.split('\n')) {
		const [full, short] = line.split('\t');
		if (!full || !short) {
			continue;
		}
		const branch = full.startsWith('refs/heads/');
		picks.push({
			label: short,
			description: branch ? 'Branch' : 'Tag',
			ref: full,
			displayRef: short
		});
	}
	let log = '';
	try {
		log = await git(repoRoot, ['log', '-n', '20', '--format=%H%x09%h%x09%s']);
	} catch {
		// No commits yet; the list still has HEAD.
		log = '';
	}
	for (const line of log.split('\n')) {
		const [hash, short, subject] = line.split('\t');
		if (!hash || !short) {
			continue;
		}
		picks.push({
			label: `${short} ${subject ?? ''}`.trim(),
			description: 'Commit',
			ref: hash,
			displayRef: short
		});
	}
	return picks;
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
