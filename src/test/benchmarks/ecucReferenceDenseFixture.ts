/**
 * Test-only generator for a reference-dense ECUC values document.
 *
 * The original large fixture repeats modules with parameters only, so every
 * reference row resolves through `pathIndex.get(exact)` and `resolvePath`
 * never scans. This generator adds partial-reference targets: the raw paths
 * omit the package prefix, which is exactly the shape that made
 * `suffixMatches` scan every key. The file is generated at runtime and is
 * never written to git.
 *
 * Defaults: 2 modules, 36,500 containers each (73,000), 1 parameter per
 * container plus a second parameter on 15,000 containers per module (103,000),
 * and one reference on 10,000 containers per module (20,000). That is
 * 196,002 rows and 950,024 source lines.
 */
import { arxmlDocument, arxmlPreamble, containerPreamble, indent as indentBy, moduleEpilogue, modulePreamble } from './benchmarkUtils';

const MODULE_COUNT = 2;
const CONTAINERS_PER_MODULE = 36_500;
const EXTRA_PARAMETER_CONTAINERS = 15_000;
const REFERENCE_CONTAINERS = 10_000;

/** The acceptance target for building the reference-dense rows. */
export const REFERENCE_DENSE_TARGET_MS = 2_000;

export interface ReferenceDenseScale {
	moduleCount?: number;
	containersPerModule?: number;
	/** Containers per module that get a second parameter (in addition to one each). */
	extraParameterContainers?: number;
	/** Containers per module that get one reference. */
	referenceContainers?: number;
}

export type FixtureSide = 'left' | 'right';

const indent = (depth: number): string => indentBy(depth);

function scaleValue(value: number | undefined, fallback: number): number {
	return value ?? fallback;
}

function containerShortName(module: number, container: number): string {
	return `C${module}_${container}`;
}

function parameterValue(side: FixtureSide, module: number, container: number, slot: number): string {
	const value = (module * 1_000_003 + container * 7 + slot) % 1_000_000;
	return side === 'right' && value % 97 === 0 ? String(value + 1) : String(value);
}

function pushParameter(
	lines: string[],
	depth: number,
	module: number,
	container: number,
	slot: number,
	side: FixtureSide
): void {
	const path = `/SyntheticPkg/Module${module}/${containerShortName(module, container)}/Parameter${slot}`;
	lines.push(`${indent(depth)}<ECUC-NUMERICAL-PARAM-VALUE>`);
	lines.push(
		`${indent(depth + 1)}<DEFINITION-REF DEST="ECUC-INTEGER-PARAM-DEF">${path}</DEFINITION-REF>`
	);
	lines.push(`${indent(depth + 1)}<VALUE>${parameterValue(side, module, container, slot)}</VALUE>`);
	lines.push(`${indent(depth)}</ECUC-NUMERICAL-PARAM-VALUE>`);
}

function pushReference(
	lines: string[],
	depth: number,
	module: number,
	container: number,
	moduleCount: number,
	containersPerModule: number,
	target: number
): void {
	// The target omits `/SyntheticPkg`, so resolution must try a suffix.
	const targetModule = (module + 1) % moduleCount;
	const raw = `/Module${targetModule}/${containerShortName(targetModule, target)}`;
	lines.push(`${indent(depth)}<ECUC-REFERENCE-VALUE>`);
	lines.push(
		`${indent(depth + 1)}<DEFINITION-REF DEST="ECUC-REFERENCE-DEF">/SyntheticPkg/ModuleDefs/Module${module}/Ref</DEFINITION-REF>`
	);
	lines.push(
		`${indent(depth + 1)}<VALUE-REF DEST="ECUC-CONTAINER-VALUE">${raw}</VALUE-REF>`
	);
	lines.push(`${indent(depth)}</ECUC-REFERENCE-VALUE>`);
}

function pushContainer(
	lines: string[],
	depth: number,
	module: number,
	container: number,
	side: FixtureSide,
	scale: Required<ReferenceDenseScale>
): void {
	const shortName = containerShortName(module, container);
	const path = `/SyntheticPkg/ModuleDefs/Module${module}/${shortName}`;
	containerPreamble(lines, indent, depth, shortName, path);
	pushParameter(lines, depth + 2, module, container, 0, side);
	if (container < scale.extraParameterContainers) {
		pushParameter(lines, depth + 2, module, container, 1, side);
	}
	lines.push(`${indent(depth + 1)}</PARAMETER-VALUES>`);
	if (container < scale.referenceContainers) {
		lines.push(`${indent(depth + 1)}<REFERENCE-VALUES>`);
		const target = (container * 7 + 13) % scale.containersPerModule;
		pushReference(lines, depth + 2, module, container, scale.moduleCount, scale.containersPerModule, target);
		lines.push(`${indent(depth + 1)}</REFERENCE-VALUES>`);
	}
	lines.push(`${indent(depth)}</ECUC-CONTAINER-VALUE>`);
}

/** Builds the synthetic reference-dense ECUC values ARXML. */
export function buildReferenceDenseArxml(
	side: FixtureSide = 'left',
	scale: ReferenceDenseScale = {}
): string {
	const resolved: Required<ReferenceDenseScale> = {
		moduleCount: scaleValue(scale.moduleCount, MODULE_COUNT),
		containersPerModule: scaleValue(scale.containersPerModule, CONTAINERS_PER_MODULE),
		extraParameterContainers: scaleValue(
			scale.extraParameterContainers,
			EXTRA_PARAMETER_CONTAINERS
		),
		referenceContainers: scaleValue(scale.referenceContainers, REFERENCE_CONTAINERS),
	};
	const lines = arxmlPreamble(indent);
	for (let module = 0; module < resolved.moduleCount; module++) {
		modulePreamble(lines, indent, module);
		for (let container = 0; container < resolved.containersPerModule; container++) {
			pushContainer(lines, 6, module, container, side, resolved);
		}
		moduleEpilogue(lines, indent);
	}
	return arxmlDocument(lines, indent);
}
