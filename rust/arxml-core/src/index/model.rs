//! The workspace-index value model.
//!
//! This mirrors `src/core/index/indexModel.ts` exactly: the same field names,
//! the same optional fields, and the same UTF-16 `Range`. The TypeScript builder
//! is the oracle until the parity gate (B3) retires it, so this model must not
//! grow fields the oracle does not emit.

use serde::{Deserialize, Serialize};

use crate::ecuc::text::Range;

/// One ECUC value element found in a file.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexElement {
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    /// The enclosing module/container path for a parameter value.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub short_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub definition_ref: Option<String>,
    /// The `DEST` of the element's `DEFINITION-REF`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub definition_dest: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub uuid: Option<String>,
    /// Decoded parameter `<VALUE>` text, when present.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    /// Normalized own `VARIATION-POINT/SW-SYSCOND` text, when present.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub syscond: Option<String>,
    /// Own guard plus every ancestor's, in document order; absent when unguarded.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effective_syscond: Option<String>,
    /// FNV-1a over the element's normalized subtree, for modules and containers.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content_hash: Option<u32>,
    pub file: String,
    pub range: Range,
}

/// One ECUC reference value, with the information needed for cross-file lookup.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexReference {
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub definition_ref: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub definition_dest: Option<String>,
    /// The AR path of the containing module/container, when one is known.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub short_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub uuid: Option<String>,
    /// Verbatim `VALUE-REF` / `TARGET-REF` text.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_raw_path: Option<String>,
    /// `DEST` of the `VALUE-REF` / `TARGET-REF`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_dest: Option<String>,
    pub context_paths: Vec<String>,
    /// Normalized own `VARIATION-POINT/SW-SYSCOND` text, when present.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub syscond: Option<String>,
    /// Own guard plus every ancestor's, in document order; absent when unguarded.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effective_syscond: Option<String>,
    pub file: String,
    pub range: Range,
}

/// One ECUC definition element (a module, container, parameter or reference
/// definition). The raw fields are kept deliberately: `definitions.ts` owns the
/// normalization and the display rules.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexDefinition {
    /// The definition's own AR path, e.g. `/Pack/Mod/Cont/Param`.
    pub path: String,
    /// The element tag, e.g. `ECUC-INTEGER-PARAM-DEF`.
    pub kind: String,
    pub short_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_value: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lower_limit: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub upper_limit: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub min_value: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_value: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub min_length: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_length: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lower_multiplicity: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub upper_multiplicity: Option<String>,
    /// AUTOSAR's `UPPER-MULTIPLICITY-INFINITE` flag, when present.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub upper_multiplicity_infinite: Option<bool>,
    /// The `DESTINATION-REF` text (the target AR path).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub destination_ref: Option<String>,
    /// The `DEST` attribute of `DESTINATION-REF` (the target type).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub destination_dest: Option<String>,
    /// AUTOSAR `WITH-AUTO`: the configuration tool assigns this element.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub with_auto: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub literals: Option<Vec<String>>,
    pub file: String,
    pub range: Range,
}

/// One file's contribution to the workspace index.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileIndex {
    pub uri: String,
    /// Schema release from `xsi:schemaLocation`, when present.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub schema_release: Option<String>,
    /// Every `AR-PACKAGE` path this file contributes to.
    pub packages: Vec<String>,
    /// UTF-16 offsets of every line start, for diagnostic positions.
    pub line_starts: Vec<u32>,
    pub elements: Vec<IndexElement>,
    pub references: Vec<IndexReference>,
    pub definitions: Vec<IndexDefinition>,
}

/// Aggregate counts for the status bar and tests.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexStats {
    pub files: usize,
    pub elements: usize,
    pub references: usize,
    pub definitions: usize,
    pub packages: usize,
}
