//! Per-file workspace index: the Rust port of `src/core/index/indexBuilder.ts`,
//! `xmlStream.ts` and `indexModel.ts`.
//!
//! The TypeScript builder remains the oracle until the parity gate (B3). This
//! module preserves its value model, UTF-16 offsets, entity decoding, FNV
//! content hashes and chunked-tokenizer behavior exactly.

pub mod builder;
pub mod model;
pub mod stream;

pub use builder::{build_file_index, build_file_index_chunked, FileIndexBuilder};
pub use model::{FileIndex, IndexDefinition, IndexElement, IndexReference, IndexStats};
pub use stream::{XmlEvent, XmlStreamParser};
