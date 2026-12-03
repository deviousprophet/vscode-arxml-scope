const esbuild = require("esbuild");

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

/**
 * @type {import('esbuild').Plugin}
 */
const esbuildProblemMatcherPlugin = {
	name: 'esbuild-problem-matcher',

	setup(build) {
		build.onStart(() => {
			console.log('[watch] build started');
		});
		build.onEnd((result) => {
			result.errors.forEach(({ text, location }) => {
				console.error(`✘ [ERROR] ${text}`);
				console.error(`    ${location.file}:${location.line}:${location.column}:`);
			});
			console.log('[watch] build finished');
		});
	},
};

function currentChunkNames(path, metafile) {
	const current = new Set();
	if (!metafile) {
		return current;
	}
	for (const output of Object.keys(metafile.outputs)) {
		const match = path.basename(output).match(/^(chunk-[^.]+)\./);
		if (match) current.add(match[1]);
	}
	return current;
}

function pruneStaleChunks(fs, path, files, currentChunks) {
	for (const file of files) {
		const match = file.match(/^(chunk-[^.]+)\./);
		if (match && !currentChunks.has(match[1])) {
			fs.rmSync(path.join('dist', file), { force: true });
		}
	}
}

function isReadableJs(fs, full, file) {
	return file.endsWith('.js') && fs.existsSync(full);
}

function referencedCssFiles(fs, path, files) {
	const referenced = new Set();
	for (const file of files) {
		const full = path.join('dist', file);
		if (!isReadableJs(fs, full, file)) continue;
		const text = fs.readFileSync(full, 'utf8');
		for (const match of text.matchAll(/import\s*["']([^"']+\.css)["']/g)) {
			referenced.add(path.basename(match[1]));
		}
	}
	return referenced;
}

function isCssChunk(file) {
	return file.startsWith('chunk-') && file.endsWith('.css');
}

function shouldPruneCss(fs, full, file, referenced) {
	return isCssChunk(file) && !referenced.has(file) && fs.existsSync(full);
}

function pruneUnreferencedCss(fs, path, files, referenced) {
	for (const file of files) {
		const full = path.join('dist', file);
		if (shouldPruneCss(fs, full, file, referenced)) {
			fs.rmSync(full, { force: true });
		}
	}
}

function pruneSourceMaps(fs, path, files) {
	for (const file of files) {
		const full = path.join('dist', file);
		if (file.endsWith('.map') && fs.existsSync(full)) {
			fs.rmSync(full, { force: true });
		}
	}
}

/**
 * Shared chunks get content-hashed names. esbuild never deletes an old chunk,
 * so prune chunks from a previous build and drop `chunk-*.css` files that no
 * JS module imports. Both page entries statically import the same CSS graph, so
 * esbuild already inlines it in each entry stylesheet; the chunk CSS copies are
 * dead. Keep the metafile as the source of truth for the current build.
 *
 * @type {import('esbuild').Plugin}
 */
const pruneChunkOutputsPlugin = {
	name: 'prune-chunk-outputs',
	setup(build) {
		build.onEnd((result) => {
			const fs = require('fs');
			const path = require('path');
			let files;
			try {
				files = fs.readdirSync('dist');
			} catch {
				return;
			}
			const currentChunks = currentChunkNames(path, result.metafile);
			pruneStaleChunks(fs, path, files, currentChunks);
			const referenced = referencedCssFiles(fs, path, files);
			pruneUnreferencedCss(fs, path, files, referenced);
			// Production emits no source maps; clear any left by a previous dev build.
			if (production) {
				pruneSourceMaps(fs, path, files);
			}
		});
	},
};

/**
 * The extension host imports webview components for their static HTML builders.
 * Those modules carry side-effect CSS imports that only the browser bundles need;
 * stub them for the Node bundle so no CSS artifact is emitted beside extension.js.
 * @type {import('esbuild').Plugin}
 */
const ignoreCssPlugin = {
	name: 'ignore-css',
	setup(build) {
		build.onResolve({ filter: /\.css$/ }, args => ({
			path: args.path,
			namespace: 'ignore-css',
		}));
		build.onLoad({ filter: /.*/, namespace: 'ignore-css' }, () => ({
			contents: '',
			loader: 'js',
		}));
	},
};

async function main() {
	// Extension host bundle
	const ctx = await esbuild.context({
		entryPoints: [
			'src/extension.ts'
		],
		bundle: true,
		format: 'cjs',
		minify: production,
		sourcemap: !production,
		sourcesContent: false,
		platform: 'node',
		outfile: 'dist/extension.js',
		external: ['vscode'],
		logLevel: 'silent',
		plugins: [
			ignoreCssPlugin,
			esbuildProblemMatcherPlugin,
		],
	});

	// Editor, diff and large-file notice pages: one ESM build with splitting so
	// Monaco and the shared components live in common chunks instead of being
	// copied into both page bundles. Each page stays an independent webview; the
	// shared chunks are just files on disk. CSS is emitted as dist/<page>.css
	// beside the entry and loaded through asWebviewUri.
	const ctxPages = await esbuild.context({
		entryPoints: [
			{ in: 'src/webview/editorMonaco.ts', out: 'editorViewer' },
			{ in: 'src/webview/diffMonaco.ts', out: 'diffViewer' },
			{ in: 'src/webview/largeFileNotice.ts', out: 'largeFileNotice' },
		],
		bundle: true,
		format: 'esm',
		splitting: true,
		minify: production,
		sourcemap: !production,
		sourcesContent: false,
		platform: 'browser',
		outdir: 'dist',
		entryNames: '[name]',
		chunkNames: 'chunk-[hash]',
		metafile: true,
		loader: { '.ttf': 'file' },
		assetNames: 'assets/[name]-[hash]',
		logLevel: 'silent',
		plugins: [
			esbuildProblemMatcherPlugin,
			pruneChunkOutputsPlugin,
		],
	});

	// Monaco worker bundle. The page fetches it once and creates a blob worker.
	const ctxWorker = await esbuild.context({
		entryPoints: [
			'src/webview/monaco/worker.ts'
		],
		bundle: true,
		format: 'iife',
		minify: production,
		sourcemap: !production,
		sourcesContent: false,
		platform: 'browser',
		outfile: 'dist/monaco.worker.js',
		logLevel: 'silent',
		plugins: [
			esbuildProblemMatcherPlugin,
		],
	});

	if (watch) {
		await Promise.all([ctx.watch(), ctxPages.watch(), ctxWorker.watch()]);
	} else {
		await ctx.rebuild();
		await ctxPages.rebuild();
		await ctxWorker.rebuild();
		await Promise.all([ctx.dispose(), ctxPages.dispose(), ctxWorker.dispose()]);
	}
}

main().catch(e => {
	console.error(e);
	process.exit(1);
});
