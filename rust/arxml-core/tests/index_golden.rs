//! Golden cases for the Rust per-file index builder.
//!
//! The expected JSON is generated from the TypeScript builder (`buildFileIndex`)
//! for the same fixtures; the TypeScript index stays the oracle until the parity
//! gate (B3). `src/test/parity/indexGolden.test.ts` also compares the engine's
//! `index.file` response against the live TypeScript output.

use arxml_core::index::{build_file_index, build_file_index_chunked, FileIndex};

#[path = "support/parity.rs"]
mod parity;

const VALUES: &str = include_str!("../../../src/test/fixtures/index/values.arxml");
const MODULE_DEF: &str = include_str!("../../../src/test/fixtures/index/module-def.arxml");
const SUFFIXES: &str = include_str!("../../../src/test/fixtures/suffixes.arxml");
const CDATA: &str = include_str!("../../../src/test/fixtures/editing/cdata.arxml");
const CRLF: &str = include_str!("../../../src/test/fixtures/editing/crlf.arxml");

/// `(golden name, parity id, uri, text)`. The id matches the TypeScript comparison
/// in `src/test/parity/indexGolden.test.ts`: fixture path below
/// `src/test/fixtures` without the `.arxml` suffix.
const CASES: &[(&str, &str, &str, &str)] = &[
    ("values", "index/values", "file:///values.arxml", VALUES),
    (
        "module-def",
        "index/module-def",
        "file:///module-def.arxml",
        MODULE_DEF,
    ),
    ("suffixes", "suffixes", "file:///suffixes.arxml", SUFFIXES),
    (
        "cdata",
        "editing/cdata",
        "file:///editing/cdata.arxml",
        CDATA,
    ),
    ("crlf", "editing/crlf", "file:///editing/crlf.arxml", CRLF),
];

fn golden(name: &str) -> serde_json::Value {
    let source = match name {
        "values" => include_str!("golden/index/values.json"),
        "module-def" => include_str!("golden/index/module-def.json"),
        "suffixes" => include_str!("golden/index/suffixes.json"),
        "cdata" => include_str!("golden/index/cdata.json"),
        "crlf" => include_str!("golden/index/crlf.json"),
        other => panic!("unknown golden {other}"),
    };
    serde_json::from_str(source).expect("golden JSON")
}

fn first_difference(
    actual: &serde_json::Value,
    expected: &serde_json::Value,
    path: &str,
) -> Option<String> {
    match (actual, expected) {
        (serde_json::Value::Object(left), serde_json::Value::Object(right)) => {
            for (key, value) in left {
                let next = format!("{path}.{key}");
                match right.get(key) {
                    Some(other) => {
                        if let Some(found) = first_difference(value, other, &next) {
                            return Some(found);
                        }
                    }
                    None => return Some(format!("{next}: unexpected in Rust: {value}")),
                }
            }
            for key in right.keys() {
                if !left.contains_key(key) {
                    return Some(format!("{path}.{key}: missing from Rust"));
                }
            }
            None
        }
        (serde_json::Value::Array(left), serde_json::Value::Array(right)) => {
            if left.len() != right.len() {
                return Some(format!("{path}: length {} != {}", left.len(), right.len()));
            }
            for (index, (value, other)) in left.iter().zip(right).enumerate() {
                if let Some(found) = first_difference(value, other, &format!("{path}[{index}]")) {
                    return Some(found);
                }
            }
            None
        }
        _ if actual != expected => Some(format!("{path}: {actual} != {expected}")),
        _ => None,
    }
}

fn assert_golden(name: &str, id: &str, uri: &str, text: &str) -> FileIndex {
    let actual = build_file_index(uri, text);
    let actual_value = serde_json::to_value(&actual).expect("index JSON");
    let expected = golden(name);
    if let Some(difference) = first_difference(&actual_value, &expected, name) {
        let id = format!("index:{id}");
        assert!(
            parity::is_recorded(&id),
            "unrecorded index parity difference at {id}: {difference}; if intentional, add it to src/test/parity/intentional-differences.json"
        );
    }
    actual
}

#[test]
fn matches_the_typescript_builder() {
    for (name, id, uri, text) in CASES {
        assert_golden(name, id, uri, text);
    }
}

#[test]
fn chunked_and_whole_inputs_build_the_same_index() {
    for (name, _, uri, text) in CASES {
        let whole = build_file_index(uri, text);
        for size in 1..=64 {
            let mut chunks = Vec::new();
            let mut start = 0;
            while start < text.len() {
                let mut end = (start + size).min(text.len());
                while !text.is_char_boundary(end) {
                    end += 1;
                }
                chunks.push(&text[start..end]);
                start = end;
            }
            let chunked = build_file_index_chunked(uri, &chunks);
            assert_eq!(chunked, whole, "{name} chunk size {size}");
        }
    }
}
