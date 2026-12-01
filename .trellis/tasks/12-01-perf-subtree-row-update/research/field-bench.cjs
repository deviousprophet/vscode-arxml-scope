// Incremental short-name edit benchmark.
//
// Adapted from the ad-hoc `field-bench2.cjs`: a fresh document per edit, so every
// sample is one `updateDocument` on an unedited 20 MiB file (parse cost excluded).
// Reports p50/p90 and the patch size for a container rename and a module rename.
const fs = require('node:fs');
const path = require('node:path');

const root = 'H:/workspace/vscode-arxml-scope';
const sample = 'H:/workspace/sample/arxml/all-cases.arxml';

const { EngineClient } = require(path.join(root, 'out/host/engine/engineClient.js'));
const { createEngine } = require(path.join(root, 'out/host/engine/coreEngine.js'));
const { enginePath } = require(path.join(root, 'out/host/engine/engineLoader.js'));

const options = { sort: 'all', sortExcept: [] };

function percentile(sorted, fraction) {
	const index = Math.min(sorted.length - 1, Math.floor(sorted.length * fraction));
	return sorted[index];
}

async function measure(engine, label, pick, iterations) {
	const text = fs.readFileSync(sample, 'utf8');
	const edit = pick(text);
	const times = [];
	let rows = 0;
	let structural = false;

	for (let run = 0; run < iterations; run += 1) {
		const id = await engine.openDocument(`file:///${label}-${run}.arxml`, text, options);
		const started = performance.now();
		const patch = await engine.updateDocument(id, [edit]);
		times.push(performance.now() - started);
		if (patch) {
			rows = patch.rows.length;
			structural = patch.structural;
		}
		await engine.closeDocument(id);
	}

	times.sort((left, right) => left - right);
	console.log(
		JSON.stringify({
			case: label,
			runs: iterations,
			p50: Number(percentile(times, 0.5).toFixed(1)),
			p90: Number(percentile(times, 0.9).toFixed(1)),
			min: Number(times[0].toFixed(1)),
			max: Number(times[times.length - 1].toFixed(1)),
			patchRows: rows,
			structural
		})
	);
}

function shortNameEdit(text, name, replacement) {
	const marker = `<SHORT-NAME>${name}</SHORT-NAME>`;
	const found = text.indexOf(marker);
	if (found < 0) {
		throw new Error(`short name not found: ${name}`);
	}
	const start = found + '<SHORT-NAME>'.length;
	return { start, end: start + name.length, text: replacement };
}

(async () => {
	const binary = enginePath(root, 'win32', 'x64');
	const client = await EngineClient.start({ binary, root, onExit: () => {} });
	const engine = createEngine(client, '0.11.0');

	await measure(
		engine,
		'container-rename',
		(text) => shortNameEdit(text, 'Container_0', 'Container_0123'),
		9
	);
	await measure(
		engine,
		'module-rename',
		(text) => shortNameEdit(text, 'CanIf', 'CanIfRenamed'),
		7
	);

	client.dispose();
})();
