//! Value validation and XML escaping.
//!
//! Refusals return a reason and mutate nothing; an unchanged value is refused so
//! idling cannot dirty the document. A port of `core/ecuc/validate.ts`, refusal
//! strings included.

use super::model::ParameterNode;
use super::text::escape_xml;

// The scalar grammars are shared with the host (`core/ecuc/validate.ts`) and pinned
// case by case in `src/test/fixtures/valueGrammar.json`. Boolean is exactly
// `true|false`. Float is `-?(digits | digits.digits[(e|E)[+-]digits] |
// digits(e|E)[+-]digits)`; `NaN`, `Infinity`, hexadecimal and a bare exponent are
// refused. The typed integer grammar adds binary; the legacy untyped numeric rule
// below deliberately keeps the host's narrower set.

pub struct ValidationOk {
    pub text: String,
}

pub type ValidationResult = Result<ValidationOk, String>;

fn is_boolean(input: &str) -> bool {
    input == "true" || input == "false"
}

fn is_decimal_integer(input: &str) -> bool {
    let body = input.strip_prefix('-').unwrap_or(input);
    !body.is_empty() && body.bytes().all(|b| b.is_ascii_digit())
}

fn is_hexadecimal(input: &str) -> bool {
    let Some(rest) = input
        .strip_prefix("0x")
        .or_else(|| input.strip_prefix("0X"))
    else {
        return false;
    };
    !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_hexdigit())
}

fn is_binary(input: &str) -> bool {
    let Some(rest) = input
        .strip_prefix("0b")
        .or_else(|| input.strip_prefix("0B"))
    else {
        return false;
    };
    !rest.is_empty() && rest.bytes().all(|b| b == b'0' || b == b'1')
}

/// `-?\d+\.\d+([eE][+-]?\d+)?`
fn is_decimal_fraction(input: &str) -> bool {
    let body = input.strip_prefix('-').unwrap_or(input);
    let Some((integer, fraction)) = body.split_once('.') else {
        return false;
    };
    if integer.is_empty() || !integer.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    let fraction = match fraction.find(['e', 'E']) {
        Some(index) => {
            let (digits, exponent) = fraction.split_at(index);
            let exponent = &exponent[1..];
            let exponent_body = exponent.strip_prefix(['+', '-']).unwrap_or(exponent);
            if exponent_body.is_empty() || !exponent_body.bytes().all(|b| b.is_ascii_digit()) {
                return false;
            }
            digits
        }
        None => fraction,
    };
    !fraction.is_empty() && fraction.bytes().all(|b| b.is_ascii_digit())
}

/// `-?(?:\d+|0[xX][0-9A-Fa-f]+|0[bB][01]+)`
fn is_integer_literal(input: &str) -> bool {
    let body = input.strip_prefix('-').unwrap_or(input);
    is_decimal_integer(body) || is_hexadecimal(body) || is_binary(body)
}

/// `-?(?:\d+|\d+\.\d+(?:[eE][+-]?\d+)?|\d+[eE][+-]?\d+)`
fn is_float_literal(input: &str) -> bool {
    let body = input.strip_prefix('-').unwrap_or(input);
    if is_decimal_integer(body) {
        return true;
    }
    if let Some((integer, fraction)) = body.split_once('.') {
        return is_decimal_integer(integer) && is_decimal_fraction(body) && !fraction.is_empty();
    }
    let Some(index) = body.find(['e', 'E']) else {
        return false;
    };
    let (integer, exponent) = body.split_at(index);
    let exponent = &exponent[1..];
    let exponent_body = exponent.strip_prefix(['+', '-']).unwrap_or(exponent);
    is_decimal_integer(integer)
        && !exponent_body.is_empty()
        && exponent_body.bytes().all(|b| b.is_ascii_digit())
}

/// The legacy numeric grammar for a parameter with no narrowing `DEST`:
/// `true|false`, a signed decimal integer, an unsigned hexadecimal literal or a
/// decimal fraction. Matches `isNumericLiteral` in `core/ecuc/validate.ts`, so
/// binary and signed hexadecimal are refused here (unlike the typed integer rule).
fn is_legacy_numeric_literal(input: &str) -> bool {
    is_boolean(input)
        || is_decimal_integer(input)
        || is_hexadecimal(input)
        || is_decimal_fraction(input)
}

/// A letter or `_`, then letters, digits and `_`.
fn is_short_name(input: &str) -> bool {
    let mut bytes = input.bytes();
    match bytes.next() {
        Some(first) if first.is_ascii_alphabetic() || first == b'_' => {}
        _ => return false,
    }
    bytes.all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

/// An absolute `/`-separated path with no empty segment.
fn is_absolute_path(input: &str) -> bool {
    let Some(rest) = input.strip_prefix('/') else {
        return false;
    };
    if rest.is_empty() {
        return false;
    }
    rest.split('/').all(|segment| {
        !segment.is_empty()
            && !segment
                .chars()
                .any(|ch| ch.is_whitespace() || matches!(ch, '/' | '<' | '>' | '"' | '\'' | '&'))
    })
}

/// XML 1.0 legal characters; anything else cannot be represented even escaped.
fn xml_refusal(input: &str, subject: &str) -> Option<String> {
    let illegal = input.chars().any(|ch| {
        let code = ch as u32;
        !(code == 0x9
            || code == 0xA
            || code == 0xD
            || (0x20..=0xD7FF).contains(&code)
            || (0xE000..=0xFFFD).contains(&code)
            || (0x10000..=0x10FFFF).contains(&code))
    });
    illegal.then(|| format!("{subject} contains a character XML cannot represent"))
}

fn value_or_refusal(parameter: &ParameterNode, input: &str) -> ValidationResult {
    if let Some(reason) = xml_refusal(input, "the value") {
        return Err(reason);
    }
    if input == parameter.display_value.as_deref().unwrap_or("") {
        return Err("the value is unchanged".to_string());
    }
    Ok(ValidationOk {
        text: escape_xml(input),
    })
}

fn typed_refusal(parameter: &ParameterNode, input: &str) -> Option<String> {
    match parameter.definition_dest.as_deref() {
        Some("ECUC-BOOLEAN-PARAM-DEF") if !is_boolean(input) => Some(format!(
            "\"{input}\" is not a boolean value (true or false)"
        )),
        Some("ECUC-INTEGER-PARAM-DEF") if !is_integer_literal(input) => Some(format!(
            "\"{input}\" is not an integer (decimal, hexadecimal or binary)"
        )),
        Some("ECUC-FLOAT-PARAM-DEF") if !is_float_literal(input) => Some(format!(
            "\"{input}\" is not a decimal or floating-point value"
        )),
        _ => None,
    }
}

fn has_typed_dest(definition_dest: Option<&str>) -> bool {
    matches!(
        definition_dest,
        Some("ECUC-BOOLEAN-PARAM-DEF")
            | Some("ECUC-INTEGER-PARAM-DEF")
            | Some("ECUC-FLOAT-PARAM-DEF")
    )
}

fn untyped_refusal(parameter: &ParameterNode, input: &str) -> Option<String> {
    if has_typed_dest(parameter.definition_dest.as_deref()) || !parameter.numeric {
        return None;
    }
    if is_legacy_numeric_literal(input) {
        return None;
    }
    Some(format!(
        "\"{input}\" is not a valid numerical value (true, false, integer, hexadecimal or decimal fraction)"
    ))
}

/// Validates `input` for parameter `parameter` and returns the escaped text to write.
pub fn validate_value(parameter: &ParameterNode, input: &str) -> ValidationResult {
    if let Some(reason) = typed_refusal(parameter, input) {
        return Err(reason);
    }
    if let Some(reason) = untyped_refusal(parameter, input) {
        return Err(reason);
    }
    value_or_refusal(parameter, input)
}

/// Validates `input` as a container's `SHORT-NAME` text.
pub fn validate_short_name(input: &str) -> ValidationResult {
    if input.is_empty() {
        return Err("the short name is empty".to_string());
    }
    if let Some(reason) = xml_refusal(input, "the short name") {
        return Err(reason);
    }
    if !is_short_name(input) {
        return Err(format!(
            "\"{input}\" is not a valid short name (letters, digits and underscores, not starting with a digit)"
        ));
    }
    Ok(ValidationOk {
        text: escape_xml(input),
    })
}

/// Validates `input` as a container's `DEFINITION-REF` text.
pub fn validate_definition_ref(input: &str) -> ValidationResult {
    if input.is_empty() {
        return Err("the definition reference is empty".to_string());
    }
    if let Some(reason) = xml_refusal(input, "the definition reference") {
        return Err(reason);
    }
    if !is_absolute_path(input) {
        return Err(format!(
            "\"{input}\" is not a valid definition reference path (an absolute /-separated path)"
        ));
    }
    Ok(ValidationOk {
        text: escape_xml(input),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The one table both implementations read; the TypeScript test resolves the
    /// same file from the repository root.
    const GOLDEN: &str = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../src/test/fixtures/valueGrammar.json"
    );

    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Golden {
        values: Vec<ValueCase>,
        short_names: Vec<TextCase>,
        definition_refs: Vec<TextCase>,
    }

    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct ValueCase {
        name: String,
        numeric: bool,
        #[serde(default)]
        definition_dest: Option<String>,
        #[serde(default)]
        display_value: Option<String>,
        input: String,
        ok: bool,
        #[serde(default)]
        text: Option<String>,
        #[serde(default)]
        reason: Option<String>,
    }

    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct TextCase {
        name: String,
        input: String,
        ok: bool,
        #[serde(default)]
        text: Option<String>,
        #[serde(default)]
        reason: Option<String>,
    }

    fn assert_case(
        name: &str,
        result: ValidationResult,
        ok: bool,
        text: &Option<String>,
        reason: &Option<String>,
    ) {
        match result {
            Ok(valid) => {
                assert!(
                    ok,
                    "{name}: expected refusal {reason:?}, got accept {:?}",
                    valid.text
                );
                assert_eq!(Some(valid.text.as_str()), text.as_deref(), "{name}");
            }
            Err(got) => {
                assert!(!ok, "{name}: expected accept, got refusal {got:?}");
                assert_eq!(Some(got.as_str()), reason.as_deref(), "{name}");
            }
        }
    }

    fn golden() -> Golden {
        let raw = std::fs::read_to_string(GOLDEN)
            .unwrap_or_else(|error| panic!("read {GOLDEN}: {error}"));
        serde_json::from_str(&raw).unwrap_or_else(|error| panic!("parse {GOLDEN}: {error}"))
    }

    #[test]
    fn the_shared_value_grammar_table_holds() {
        let golden = golden();
        assert!(
            !golden.values.is_empty(),
            "the golden table has value cases"
        );

        for case in &golden.values {
            let parameter = ParameterNode {
                numeric: case.numeric,
                definition_dest: case.definition_dest.clone(),
                // An input equal to the current value is refused as unchanged, so
                // cases that do not name one start from an unrelated value.
                display_value: Some(
                    case.display_value
                        .clone()
                        .unwrap_or_else(|| "unrelated".to_string()),
                ),
                ..ParameterNode::default()
            };
            assert_case(
                &case.name,
                validate_value(&parameter, &case.input),
                case.ok,
                &case.text,
                &case.reason,
            );
        }

        for case in &golden.short_names {
            assert_case(
                &case.name,
                validate_short_name(&case.input),
                case.ok,
                &case.text,
                &case.reason,
            );
        }

        for case in &golden.definition_refs {
            assert_case(
                &case.name,
                validate_definition_ref(&case.input),
                case.ok,
                &case.text,
                &case.reason,
            );
        }
    }
}
