//! Workspace index: the Rust port of `src/core/index/indexBuilder.ts`,
//! `xmlStream.ts`, `indexModel.ts`, `workspaceIndex.ts`, `glob.ts`,
//! `rebuildGuard.ts` and `src/core/text/encoding.ts`.
//!
//! The TypeScript implementation remains the oracle until the parity gate (B3).
//! This module preserves its value model, UTF-16 offsets, entity decoding, FNV
//! content hashes, chunked-tokenizer behavior, path/suffix lookups and the
//! copy-aware reverse-reference map exactly.

pub mod builder;
pub mod definitions;
pub mod encoding;
pub mod glob;
pub mod model;
pub mod rebuild_guard;
mod store;
pub mod stream;
pub mod workspace;

pub use builder::{build_file_index, build_file_index_chunked, FileIndexBuilder};
pub use definitions::{
    definition_info, definition_range, definition_type, file_name_of, multiplicity_text,
    multiplicity_value, resolve_definition, DefinitionInfo,
};
pub use encoding::{decode, decode_with, detect_encoding, DetectedEncoding};
pub use glob::{compile_excludes, ExcludeMatcher};
pub use model::{FileIndex, IndexDefinition, IndexElement, IndexReference, IndexStats};
pub use rebuild_guard::RebuildGuard;
pub use stream::{Name, XmlEvent, XmlStreamParser};
pub use workspace::{
    DefinitionUser, ElementRefusal, ElementResolution, ReferenceRefusal, ReferenceResolution,
    WorkspaceIndex,
};
