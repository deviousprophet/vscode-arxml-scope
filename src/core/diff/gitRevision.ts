/**
 * Pure mapping between a Git revision location and the virtual document that
 * carries it. The host owns the Git process and the `arxml-git:` provider; this
 * module only encodes and decodes the repository, ref and repository-relative
 * path so the mapping is testable without a Git checkout.
 */

import * as path from 'path';

/** The virtual scheme that serves a file as it exists at a Git revision. */
export const GIT_REVISION_SCHEME = 'arxml-git';

/** A repository-relative path, always with forward slashes. */
function normalizeRepoPath(filePath: string): string {
	return filePath.replace(/\\/g, '/').replace(/^\/+/, '');
}

/** The path of the virtual document; it keeps the `.arxml` extension for the gate. */
export function gitRevisionPath(relativePath: string): string {
	return `/${normalizeRepoPath(relativePath)}`;
}

/** The query that carries the repository root and the ref to the provider. */
export function gitRevisionQuery(repoRoot: string, ref: string): string {
	const params = new URLSearchParams();
	params.set('repo', repoRoot);
	params.set('ref', ref);
	return params.toString();
}

/** The repository and ref encoded in a provider URI, or `undefined` when malformed. */
export function parseGitRevisionQuery(query: string): { repo: string; ref: string } | undefined {
	const params = new URLSearchParams(query);
	const repo = params.get('repo');
	const ref = params.get('ref');
	if (!repo || !ref) {
		return undefined;
	}
	return { repo, ref };
}

/** The pane label for the Git side: `ref:path`. */
export function gitRevisionLabel(displayRef: string, relativePath: string): string {
	return `${displayRef}:${normalizeRepoPath(relativePath)}`;
}

/**
 * The path relative to `repoRoot`, or `undefined` when `filePath` is outside the
 * repository (including the repository root itself, which is never a file).
 */
function isOutsideRepository(relative: string): boolean {
	if (relative === '' || relative === '..') {
		return true;
	}
	if (relative.startsWith(`..${path.sep}`)) {
		return true;
	}
	return path.isAbsolute(relative);
}

export function repoRelativePath(repoRoot: string, filePath: string): string | undefined {
	const relative = path.relative(repoRoot, filePath);
	return isOutsideRepository(relative) ? undefined : normalizeRepoPath(relative);
}
