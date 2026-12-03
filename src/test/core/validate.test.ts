import * as assert from 'assert';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { ParameterNode } from '../../core/ecuc/model';
import {
	ValidationResult,
	escapeXml,
	isNumericLiteral,
	validateDefinitionRef,
	validateShortName,
	validateValue,
} from '../../core/ecuc/validate';

function parameter(numeric: boolean, displayValue: string, definitionDest?: string): ParameterNode {
	return {
		kind: 'parameter',
		numeric,
		definitionDest,
		definitionRef: '/D/C/Value',
		name: 'Value',
		displayValue,
		range: { start: 0, end: 0 },
	};
}

/** The refusal text, so a reason assertion does not need a union cast. */
function reasonOf(result: ValidationResult): string {
	return result.ok ? '' : result.reason;
}
/** The shared value/short-name/definition-ref table both languages consume. */
const GOLDEN = path.resolve(__dirname, '..', '..', '..', 'src', 'test', 'fixtures', 'valueGrammar.json');
interface GoldenTextCase {
	name: string;
	input: string;
	ok: boolean;
	text?: string;
	reason?: string;
}
interface GoldenValueCase extends GoldenTextCase {
	numeric: boolean;
	definitionDest?: string;
	displayValue?: string;
}
interface Golden {
	values: GoldenValueCase[];
	shortNames: GoldenTextCase[];
	definitionRefs: GoldenTextCase[];
}
function golden(): Golden {
	return JSON.parse(readFileSync(GOLDEN, 'utf8')) as Golden;
}
function assertGoldenCase(c: GoldenTextCase, result: ValidationResult): void {
	if (c.ok) {
		assert.deepStrictEqual(result, { ok: true, text: c.text }, c.name);
	} else {
		assert.deepStrictEqual(result, { ok: false, reason: c.reason }, c.name);
	}
}

function assertIntegerLiterals(candidate: ParameterNode): void {
	for (const value of ['0', '63', '-7', '0x3F', '0b00111111', '-0b10']) {
		assert.strictEqual(validateValue(candidate, value).ok, true, value);
	}
	for (const value of ['1.5', '1e5', 'true', 'abc', '0x']) {
		assert.strictEqual(validateValue(candidate, value).ok, false, value);
	}
}

function assertFloatLiterals(candidate: ParameterNode): void {
	for (const value of ['0', '1', '1.5', '-3.5', '1e5', '3.5e10']) {
		assert.strictEqual(validateValue(candidate, value).ok, true, value);
	}
	for (const value of ['0x3F', '0b11', 'true', 'abc']) {
		assert.strictEqual(validateValue(candidate, value).ok, false, value);
	}
}

function assertBooleanLiterals(candidate: ParameterNode): void {
	assert.strictEqual(validateValue(candidate, 'true').ok, true);
	assert.strictEqual(validateValue(candidate, 'false').ok, true);
	for (const value of ['TRUE', 'False', '1', '0x1', 'yes']) {
		assert.strictEqual(validateValue(candidate, value).ok, false, value);
	}
}

function assertTextLiterals(candidate: ParameterNode): void {
	assert.strictEqual(validateValue(candidate, 'anything at all').ok, true);
	assert.strictEqual(validateValue(candidate, '1.5.2').ok, true);
}

suite('validate (core)', () => {
	test('AC8: numerical literals are accepted', () => {
		const accepted = ['true', 'false', '0', '63', '-7', '0x3F', '0Xff', '3.5', '-3.5', '3.5e10', '1.0E-3'];
		for (const value of accepted) {
			const result = validateValue(parameter(true, 'unrelated'), value);
			assert.deepStrictEqual(result, { ok: true, text: value }, value);
			assert.strictEqual(isNumericLiteral(value), true, value);
		}
	});

	test('AC8: other forms are refused for a numerical parameter', () => {
		const refused = ['', 'abc', '1.5.2', '0x', '0xG1', 'trueish', ' 1', '1 ', '1e5', '+1', '1,5', '- 1', 'NaN', '0b1010'];
		for (const value of refused) {
			const result = validateValue(parameter(true, 'unrelated'), value);
			assert.strictEqual(result.ok, false, value);
			assert.strictEqual(isNumericLiteral(value), false, value);
		}
	});

	test('AC8: a textual parameter accepts any XML-representable string', () => {
		assert.deepStrictEqual(validateValue(parameter(false, 'unrelated'), 'anything at all'), {
			ok: true,
			text: 'anything at all',
		});
		assert.deepStrictEqual(validateValue(parameter(false, 'x'), ''), { ok: true, text: '' });
		assert.deepStrictEqual(validateValue(parameter(false, 'x'), '1.5.2'), { ok: true, text: '1.5.2' });
		assert.strictEqual(validateValue(parameter(false, 'x'), '\t tab and \n newline').ok, true);
	});

	test('AC8: AUTOSAR DEST types narrow the accepted literals', () => {
		assertIntegerLiterals(parameter(true, 'unrelated', 'ECUC-INTEGER-PARAM-DEF'));
		assertFloatLiterals(parameter(true, 'unrelated', 'ECUC-FLOAT-PARAM-DEF'));
		assertBooleanLiterals(parameter(true, 'unrelated', 'ECUC-BOOLEAN-PARAM-DEF'));
		assertTextLiterals(parameter(false, 'unrelated', 'ECUC-STRING-PARAM-DEF'));
	});

	test('AC8: an unchanged value is refused', () => {
		assert.deepStrictEqual(validateValue(parameter(true, '63'), '63'), {
			ok: false,
			reason: 'the value is unchanged',
		});
		assert.deepStrictEqual(validateValue(parameter(false, 'hello'), 'hello'), {
			ok: false,
			reason: 'the value is unchanged',
		});
		// A self-closing `<VALUE/>` has an empty display value, so `''` is unchanged.
		assert.strictEqual(validateValue(parameter(true, ''), '').ok, false);
	});

	test('AC8: the escaped text to write is reported', () => {
		assert.deepStrictEqual(validateValue(parameter(false, 'unrelated'), 'a & b < c > d'), {
			ok: true,
			text: 'a &amp; b &lt; c &gt; d',
		});
		// Escaping is not doubled, and `&` is escaped first.
		assert.deepStrictEqual(validateValue(parameter(false, 'unrelated'), 'a&amp;b'), {
			ok: true,
			text: 'a&amp;amp;b',
		});
		assert.strictEqual(escapeXml('<&>'), '&lt;&amp;&gt;');
	});

	test('AC8: characters XML cannot represent are refused', () => {
		for (const value of ['\u0000', '\u0001', '\u000b', '\u001f', '\uFFFE']) {
			const result = validateValue(parameter(false, 'unrelated'), value);
			assert.strictEqual(result.ok, false, JSON.stringify(value));
			assert.strictEqual(validateValue(parameter(true, 'unrelated'), value).ok, false, JSON.stringify(value));
		}
		// Tab, newline and carriage return remain legal.
		assert.strictEqual(validateValue(parameter(false, 'unrelated'), '\r\n\t').ok, true);
	});

	test('R4: a legal AUTOSAR short name is accepted', () => {
		for (const name of ['ContA', '_private', 'a', 'A1_b2']) {
			assert.deepStrictEqual(validateShortName(name), { ok: true, text: name }, name);
		}
	});

	test('R4: an invalid short name is refused with a reason', () => {
		for (const name of ['', ' ', 'Cont A', 'Cont/A', '1Cont', 'Cont-A', 'Cont.A', 'Cont&A', 'Cont\u0001']) {
			const result = validateShortName(name);
			assert.strictEqual(result.ok, false, JSON.stringify(name));
			assert.ok(result.ok === false && result.reason.length > 0, JSON.stringify(name));
		}
		assert.strictEqual(validateShortName('Cont A').ok, false);
		assert.strictEqual(validateShortName('Cont/A').ok, false);
		assert.strictEqual(validateShortName('Cont&A').ok, false);
		assert.ok(reasonOf(validateShortName('1Cont')).includes('not a valid short name'));
		assert.ok(reasonOf(validateShortName('Cont\u0001')).includes('XML cannot represent'));
	});

	test('R4: a legal definition reference path is accepted', () => {
		for (const ref of ['/A', '/Pkg/Defs/Mod/Cont', '/Pkg-x/Defs_1/Mod.2/Cont']) {
			assert.deepStrictEqual(validateDefinitionRef(ref), { ok: true, text: ref }, ref);
		}
	});

	test('R4: an invalid definition reference is refused with a reason', () => {
		for (const ref of [
			'',
			'A/B',
			'/',
			'//A',
			'/A//B',
			'/A/B/',
			'/A B',
			'/A/B ',
			' /A',
			'/A/<B',
			'/A/>B',
			'/A/&B',
			'/A/"B',
			"/A/'B",
			'/A/\u0001B',
		]) {
			const result = validateDefinitionRef(ref);
			assert.strictEqual(result.ok, false, JSON.stringify(ref));
			assert.ok(result.ok === false && result.reason.length > 0, JSON.stringify(ref));
		}
		assert.ok(reasonOf(validateDefinitionRef('A/B')).includes('absolute /-separated path'));
		assert.ok(reasonOf(validateDefinitionRef('/A/\u0001B')).includes('XML cannot represent'));
	});
	function assertValueCase(c: ReturnType<typeof golden>['values'][number]): void {
		const result = validateValue(
			parameter(c.numeric, c.displayValue ?? 'unrelated', c.definitionDest),
			c.input,
		);
		assertGoldenCase(c, result);
	}

	function assertValueCases(table: ReturnType<typeof golden>): void {
		for (const c of table.values) {
			assertValueCase(c);
		}
		for (const c of table.shortNames) {
			assertGoldenCase(c, validateShortName(c.input));
		}
		for (const c of table.definitionRefs) {
			assertGoldenCase(c, validateDefinitionRef(c.input));
		}
	}

	test('A6: the shared value grammar table holds', () => {
		const table = golden();
		assert.ok(table.values.length > 0, 'the golden table has value cases');
		assertValueCases(table);
	});
});
