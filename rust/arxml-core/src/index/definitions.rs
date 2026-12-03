//! ECUC definition normalization and lookup, the Rust port of
//! `src/core/index/definitions.ts`.
//!
//! The workspace index keeps the raw `IndexDefinition` fields. This module owns
//! the display rules: the stable type name, the declared range, the multiplicity
//! text and the provenance file name. `resolve_definition` is the lookup the
//! editor, diff and details rows share.

use serde::{Deserialize, Serialize};

use super::model::IndexDefinition;
use super::workspace::WorkspaceIndex;

/// The display shape a `DEFINITION-REF` resolves to.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DefinitionInfo {
    /// The definition element tag, e.g. `ECUC-INTEGER-PARAM-DEF`.
    pub kind: String,
    /// The normalized display type, e.g. `Integer`.
    #[serde(rename = "type")]
    pub type_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub range: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_value: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub multiplicity: Option<String>,
    /// The destination type (`DESTINATION-REF`'s `DEST`) when declared.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub destination: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub literals: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// The definition file's URI.
    pub file: String,
    /// The definition file's last path segment, for the Details row.
    pub file_name: String,
}

/// Resolves a `DEFINITION-REF` against the workspace index and normalizes it.
pub fn resolve_definition(
    index: &mut WorkspaceIndex,
    definition_ref: &str,
) -> Option<DefinitionInfo> {
    index.definition_entry(definition_ref).map(definition_info)
}

/// Normalizes one raw index record into the display shape.
pub fn definition_info(definition: &IndexDefinition) -> DefinitionInfo {
    DefinitionInfo {
        kind: definition.kind.clone(),
        type_name: definition_type(&definition.kind),
        range: definition_range(definition),
        default_value: definition.default_value.clone(),
        multiplicity: multiplicity_text(
            multiplicity_value(definition.lower_multiplicity.as_deref()),
            upper_multiplicity_value(definition),
        ),
        destination: definition
            .destination_dest
            .clone()
            .or_else(|| definition.destination_ref.clone()),
        literals: definition
            .literals
            .clone()
            .filter(|literals| !literals.is_empty()),
        description: definition.description.clone(),
        file: definition.file.clone(),
        file_name: file_name_of(&definition.file),
    }
}

/// `UPPER-MULTIPLICITY-INFINITE` wins over the textual upper bound.
fn upper_multiplicity_value(definition: &IndexDefinition) -> Option<i128> {
    if definition.upper_multiplicity_infinite == Some(true) {
        Some(-1)
    } else {
        multiplicity_value(definition.upper_multiplicity.as_deref())
    }
}

const TYPES: [(&str, &str); 12] = [
    ("ECUC-INTEGER-PARAM-DEF", "Integer"),
    ("ECUC-FLOAT-PARAM-DEF", "Float"),
    ("ECUC-BOOLEAN-PARAM-DEF", "Boolean"),
    ("ECUC-STRING-PARAM-DEF", "String"),
    ("ECUC-ENUMERATION-PARAM-DEF", "Enumeration"),
    ("ECUC-FUNCTION-NAME-DEF", "Function name"),
    ("ECUC-LINKER-SYMBOL-DEF", "Linker symbol"),
    ("ECUC-PARAM-CONF-CONTAINER-DEF", "Container"),
    ("ECUC-MODULE-DEF", "Module"),
    ("ECUC-REFERENCE-DEF", "Reference"),
    ("ECUC-INSTANCE-REFERENCE-DEF", "Instance reference"),
    ("ECUC-ADD-INFO-PARAM-DEF", "Add info parameter"),
];

/// A stable display name for a definition kind.
pub fn definition_type(kind: &str) -> String {
    if let Some((_, known)) = TYPES.iter().find(|(candidate, _)| *candidate == kind) {
        return (*known).to_string();
    }
    fallback_type(kind)
}

/// The readable fallback for a kind the table does not name.
fn fallback_type(kind: &str) -> String {
    let middle = if is_ecuc_definition(kind) {
        if kind.len() >= 9 {
            &kind[5..kind.len() - 4]
        } else {
            ""
        }
    } else {
        kind
    };
    let words = middle.to_lowercase().replace('-', " ");
    let words = words.trim();
    if words.is_empty() {
        kind.to_string()
    } else {
        capitalize(words)
    }
}

fn is_ecuc_definition(kind: &str) -> bool {
    kind.starts_with("ECUC-") && kind.ends_with("-DEF")
}

fn capitalize(text: &str) -> String {
    let mut chars = text.chars();
    match chars.next() {
        Some(first) => first.to_uppercase().chain(chars).collect(),
        None => String::new(),
    }
}

/// The declared range/length, from whichever endpoint fields the definition provides.
pub fn definition_range(definition: &IndexDefinition) -> Option<String> {
    if definition.kind == "ECUC-STRING-PARAM-DEF" {
        return joined_range(
            definition.min_length.as_deref(),
            definition.max_length.as_deref(),
            "chars",
        );
    }
    joined_range(
        definition
            .lower_limit
            .as_deref()
            .or(definition.min_value.as_deref()),
        definition
            .upper_limit
            .as_deref()
            .or(definition.max_value.as_deref()),
        "",
    )
}

fn joined_range(lower: Option<&str>, upper: Option<&str>, suffix: &str) -> Option<String> {
    let unit = if suffix.is_empty() {
        String::new()
    } else {
        format!(" {suffix}")
    };
    if let (Some(lower), Some(upper)) = (lower, upper) {
        return Some(format!("{lower} .. {upper}{unit}"));
    }
    open_range(lower, upper, &unit)
}

/// The single-endpoint forms, or nothing when neither endpoint is declared.
fn open_range(lower: Option<&str>, upper: Option<&str>, unit: &str) -> Option<String> {
    if let Some(lower) = lower {
        return Some(format!(">= {lower}{unit}"));
    }
    upper.map(|upper| format!("<= {upper}{unit}"))
}

/// Parses a multiplicity token; `*` and `UNBOUNDED` mean unlimited.
pub fn multiplicity_value(raw: Option<&str>) -> Option<i128> {
    let text = raw?.trim();
    if is_unlimited_multiplicity(text) {
        return Some(-1);
    }
    numeric_multiplicity(text)
}

fn is_unlimited_multiplicity(text: &str) -> bool {
    text == "*" || text.eq_ignore_ascii_case("unbounded")
}

fn numeric_multiplicity(text: &str) -> Option<i128> {
    if text.is_empty() || !text.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    text.parse::<i128>().ok()
}

/// The display multiplicity, or nothing when neither endpoint is declared.
pub fn multiplicity_text(lower: Option<i128>, upper: Option<i128>) -> Option<String> {
    if lower.is_none() && upper.is_none() {
        return None;
    }
    // AUTOSAR's ECUC lower multiplicity defaults to 0 when the element omits it.
    let low = lower.unwrap_or(0);
    match upper {
        None => Some(format!("{low}..")),
        Some(-1) => Some(format!("{low}..*")),
        Some(upper) => {
            if lower == Some(upper) {
                Some(format!("{low}"))
            } else {
                Some(format!("{low}..{upper}"))
            }
        }
    }
}

/// The file name in a `file:` URI, for the provenance row.
pub fn file_name_of(file: &str) -> String {
    let without_query = file.split(['?', '#']).next().unwrap_or("");
    let last = without_query.rsplit('/').next().unwrap_or("");
    if last.is_empty() {
        return file.to_string();
    }
    percent_decode(last).unwrap_or_else(|| last.to_string())
}

/// `decodeURIComponent` for the last path segment: `%XX` bytes become UTF-8.
fn percent_decode(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let mut decoded: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            let high = hex_value(*bytes.get(index + 1)?)?;
            let low = hex_value(*bytes.get(index + 2)?)?;
            decoded.push((high << 4) | low);
            index += 3;
        } else {
            let character = text[index..].chars().next()?;
            let mut buffer = [0_u8; 4];
            decoded.extend_from_slice(character.encode_utf8(&mut buffer).as_bytes());
            index += character.len_utf8();
        }
    }
    String::from_utf8(decoded).ok()
}

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn definition(kind: &str) -> IndexDefinition {
        IndexDefinition {
            path: "/P/M/D".to_string(),
            kind: kind.to_string(),
            short_name: "D".to_string(),
            description: None,
            default_value: None,
            lower_limit: None,
            upper_limit: None,
            min_value: None,
            max_value: None,
            min_length: None,
            max_length: None,
            lower_multiplicity: None,
            upper_multiplicity: None,
            upper_multiplicity_infinite: None,
            destination_ref: None,
            destination_dest: None,
            with_auto: None,
            literals: None,
            file: "file:///defs.arxml".to_string(),
            range: Default::default(),
        }
    }

    #[test]
    fn known_and_fallback_types_match_the_definition_ts_rules() {
        assert_eq!(definition_type("ECUC-INTEGER-PARAM-DEF"), "Integer");
        assert_eq!(definition_type("ECUC-STRING-PARAM-DEF"), "String");
        assert_eq!(definition_type("ECUC-UNKNOWN-THING-DEF"), "Unknown thing");
        assert_eq!(definition_type("ECUC-DEF"), "ECUC-DEF");
        assert_eq!(definition_type("OTHER"), "Other");
    }

    #[test]
    fn ranges_follow_the_string_and_numeric_sources() {
        let mut string = definition("ECUC-STRING-PARAM-DEF");
        string.min_length = Some("1".to_string());
        string.max_length = Some("12".to_string());
        assert_eq!(definition_range(&string).as_deref(), Some("1 .. 12 chars"));

        let mut numeric = definition("ECUC-INTEGER-PARAM-DEF");
        numeric.lower_limit = Some("0".to_string());
        numeric.max_value = Some("255".to_string());
        assert_eq!(definition_range(&numeric).as_deref(), Some("0 .. 255"));

        numeric.lower_limit = None;
        assert_eq!(definition_range(&numeric).as_deref(), Some("<= 255"));
        numeric.max_value = None;
        assert_eq!(definition_range(&numeric), None);
    }

    #[test]
    fn multiplicity_handles_missing_unlimited_and_equal_bounds() {
        assert_eq!(multiplicity_text(None, None), None);
        assert_eq!(multiplicity_text(Some(0), Some(1)).as_deref(), Some("0..1"));
        assert_eq!(multiplicity_text(Some(1), Some(1)).as_deref(), Some("1"));
        assert_eq!(multiplicity_text(Some(0), None).as_deref(), Some("0.."));
        assert_eq!(
            multiplicity_text(Some(0), Some(-1)).as_deref(),
            Some("0..*")
        );
        assert_eq!(multiplicity_value(Some(" UNBOUNDED ")), Some(-1));
        assert_eq!(multiplicity_value(Some(" two ")), None);
    }

    #[test]
    fn multiplicity_infinite_wins_over_the_text() {
        let mut definition = definition("ECUC-INTEGER-PARAM-DEF");
        definition.upper_multiplicity = Some("4".to_string());
        definition.upper_multiplicity_infinite = Some(true);
        let info = definition_info(&definition);
        assert_eq!(info.multiplicity.as_deref(), Some("0..*"));
    }

    #[test]
    fn info_carries_defaults_destination_literals_and_description() {
        let mut definition = definition("ECUC-ENUMERATION-PARAM-DEF");
        definition.default_value = Some("Off".to_string());
        definition.destination_dest = Some("ECUC-CONTAINER-VALUE".to_string());
        definition.literals = Some(vec!["On".to_string(), "Off".to_string()]);
        definition.description = Some("State".to_string());
        let info = definition_info(&definition);
        assert_eq!(info.type_name, "Enumeration");
        assert_eq!(info.default_value.as_deref(), Some("Off"));
        assert_eq!(info.destination.as_deref(), Some("ECUC-CONTAINER-VALUE"));
        assert_eq!(
            info.literals.as_deref(),
            Some(&["On".to_string(), "Off".to_string()][..])
        );
        assert_eq!(info.description.as_deref(), Some("State"));
        assert_eq!(info.file_name, "defs.arxml");
    }

    #[test]
    fn empty_literals_are_dropped_but_an_empty_description_is_kept() {
        let mut definition = definition("ECUC-INTEGER-PARAM-DEF");
        definition.literals = Some(Vec::new());
        definition.description = Some(String::new());
        let info = definition_info(&definition);
        assert_eq!(info.literals, None);
        assert_eq!(info.description.as_deref(), Some(""));
    }

    #[test]
    fn file_names_decode_percent_escapes_and_keep_the_raw_uri_on_failure() {
        assert_eq!(file_name_of("file:///defs.arxml"), "defs.arxml");
        assert_eq!(
            file_name_of("file:///a/defs%20one.arxml?x=1#y"),
            "defs one.arxml"
        );
        assert_eq!(file_name_of("file:///a/%ZZ.arxml"), "%ZZ.arxml");
        assert_eq!(file_name_of("file:///"), "file:///");
    }
}
