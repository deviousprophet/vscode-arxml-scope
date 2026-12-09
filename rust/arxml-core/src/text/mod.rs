//! Text-document features: reference tokens, symbols, links and hover.
//!
//! Offsets and ranges are UTF-16 code units, matching `vscode.Position` and the
//! `EcucDocumentModel` the scanner produces. The cache keeps one parse per URI
//! and document version so every request after `text.open` reuses it.

pub mod hover;
pub mod links;
pub mod symbols;
pub mod tokens;

use std::collections::HashMap;

use crate::ecuc::node_id::{build_node_index, NodeIndex};
use crate::ecuc::{scan_ecuc_values, EcucDocumentModel};

/// One cached document: the model (only for ECUC-Values text) and its node index.
pub struct TextDocument {
    pub version: i64,
    pub ecuc: bool,
    model: Option<EcucDocumentModel>,
    index: NodeIndex,
}

impl TextDocument {
    fn new(version: i64, uri: &str, text: &str) -> Self {
        if !is_ecuc_values(uri, text) {
            return Self {
                version,
                ecuc: false,
                model: None,
                index: NodeIndex::default(),
            };
        }
        let model = scan_ecuc_values(text.to_string());
        let index = build_node_index(&model);
        Self {
            version,
            ecuc: true,
            model: Some(model),
            index,
        }
    }

    pub fn model(&self) -> Option<&EcucDocumentModel> {
        self.model.as_ref()
    }

    pub fn node_index(&self) -> &NodeIndex {
        &self.index
    }
}

/// Per-URI cache owned by the engine session.
#[derive(Default)]
pub struct TextCache {
    documents: HashMap<String, TextDocument>,
}

impl TextCache {
    pub fn open(&mut self, uri: &str, version: i64, text: &str) -> &TextDocument {
        self.documents
            .insert(uri.to_string(), TextDocument::new(version, uri, text));
        self.documents
            .get(uri)
            .expect("text document was just inserted")
    }

    pub fn close(&mut self, uri: &str) {
        self.documents.remove(uri);
    }

    pub fn get(&self, uri: &str) -> Option<&TextDocument> {
        self.documents.get(uri)
    }

    pub fn clear(&mut self) {
        self.documents.clear();
    }
}

/// True when `file_path` is an `.arxml` file and `text` declares ECUC-Values.
///
/// A byte-for-byte port of `isEcucValues` in `src/core/ecuc/detect.ts`: the
/// `.arxml` suffix is checked first, then a case-insensitive
/// `<[prefix:]ECUC-MODULE-CONFIGURATION-VALUES` element.
pub fn is_ecuc_values(file_path: &str, text: &str) -> bool {
    if !file_path.to_ascii_lowercase().ends_with(".arxml") {
        return false;
    }
    const NEEDLE: &[u8] = b"ECUC-MODULE-CONFIGURATION-VALUES";
    let bytes = text.as_bytes();
    let mut start = 0;
    while let Some(found) = find_ascii_case_insensitive(&bytes[start..], NEEDLE) {
        let at = start + found;
        if opens_element(bytes, at, NEEDLE.len()) {
            return true;
        }
        start = at + 1;
    }
    false
}

fn find_ascii_case_insensitive(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    let first = needle[0];
    let last_start = haystack.len() - needle.len();
    for at in 0..=last_start {
        if !haystack[at].eq_ignore_ascii_case(&first) {
            continue;
        }
        if haystack[at + 1..at + needle.len()]
            .iter()
            .zip(&needle[1..])
            .all(|(left, right)| left.eq_ignore_ascii_case(right))
        {
            return Some(at);
        }
    }
    None
}

fn opens_element(bytes: &[u8], at: usize, name_len: usize) -> bool {
    let next = bytes.get(at + name_len).copied();
    if !matches!(
        next,
        Some(b' ') | Some(b'\t') | Some(b'\r') | Some(b'\n') | Some(b'/') | Some(b'>')
    ) {
        return false;
    }
    let Some(mut index) = at.checked_sub(1) else {
        return false;
    };
    if bytes[index] == b':' {
        let Some(prefix_end) = index.checked_sub(1) else {
            return false;
        };
        index = prefix_end;
        while is_name_byte(bytes[index]) {
            let Some(previous) = index.checked_sub(1) else {
                return false;
            };
            index = previous;
        }
    }
    bytes.get(index).copied() == Some(b'<')
}

fn is_name_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-')
}

#[cfg(test)]
mod tests {
    use super::is_ecuc_values;

    const VALUES: &str = include_str!("../../../../src/test/fixtures/basic.arxml");

    #[test]
    fn detects_ecuc_values_only_for_arxml() {
        assert!(is_ecuc_values("/p/a.arxml", VALUES));
        assert!(is_ecuc_values("/p/a.ARXML", VALUES));
        assert!(!is_ecuc_values("/p/a.xml", VALUES));
        assert!(!is_ecuc_values("/p/a.arxml", "<AUTOSAR/>"));
    }

    #[test]
    fn accepts_prefixed_elements() {
        assert!(is_ecuc_values(
            "/p/a.arxml",
            "<AUTOSAR xmlns:ar=\"x\"><ar:ECUC-MODULE-CONFIGURATION-VALUES/></AUTOSAR>"
        ));
        assert!(!is_ecuc_values(
            "/p/a.arxml",
            "<AUTOSAR><NOT-ECUC-MODULE-CONFIGURATION-VALUES/></AUTOSAR>"
        ));
    }
}
