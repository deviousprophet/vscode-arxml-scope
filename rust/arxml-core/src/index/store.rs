//! Compact per-file element storage used by [`WorkspaceIndex`](super::workspace).
//!
//! The parse output (`FileIndex`) keeps every element as a full `IndexElement`
//! with owned strings. Keeping that shape for every indexed file duplicates the
//! element struct (280 bytes, mostly empty `Option<String>`s) and a string per
//! field. The workspace only needs to read those fields, so it converts each
//! file once into this store: one fixed-size row per element, with shared text
//! interned per file and unique text kept in a dense byte arena.
//!
//! The store materialises `IndexElement`/`FileIndex` values on demand. Order is
//! preserved, so a materialised `FileIndex` is indistinguishable from the parse
//! output.

use super::fast_hash::FastMap;

use super::model::{FileIndex, IndexDefinition, IndexElement, IndexReference};
use crate::ecuc::text::Range;

const F_PATH: u16 = 1 << 0;
const F_SOURCE: u16 = 1 << 1;
const F_SHORT: u16 = 1 << 2;
const F_DEFINITION: u16 = 1 << 3;
const F_VALUE: u16 = 1 << 4;
const F_DEST: u16 = 1 << 5;
const F_HASH: u16 = 1 << 6;
const F_EXTRA: u16 = 1 << 7;

/// A byte range in a [`TextArena`].
#[derive(Clone, Copy, Default)]
struct Span {
    at: u32,
    len: u32,
}

impl Span {
    const NONE: Span = Span {
        at: u32::MAX,
        len: 0,
    };

    fn is_some(self) -> bool {
        self.at != u32::MAX
    }
}

/// Unique text with a lookup index so repeated values share one copy.
#[derive(Default)]
struct Strings {
    bytes: Vec<u8>,
    spans: Vec<Span>,
    index: FastMap<u64, Bucket>,
}

/// Almost every hash bucket holds one string; collisions get a list.
enum Bucket {
    One(u32),
    Many(Vec<u32>),
}

impl Bucket {
    fn ids(&self) -> &[u32] {
        match self {
            Bucket::One(id) => std::slice::from_ref(id),
            Bucket::Many(ids) => ids,
        }
    }
}

impl Strings {
    fn intern(&mut self, value: &str) -> u32 {
        let hash = hash_bytes(value);
        if let Some(bucket) = self.index.get(&hash) {
            for &id in bucket.ids() {
                if self.get(id) == value {
                    return id;
                }
            }
        }
        let id = self.spans.len() as u32;
        let at = self.bytes.len() as u32;
        self.bytes.extend_from_slice(value.as_bytes());
        self.spans.push(Span {
            at,
            len: value.len() as u32,
        });
        match self.index.entry(hash) {
            std::collections::hash_map::Entry::Vacant(entry) => {
                entry.insert(Bucket::One(id));
            }
            std::collections::hash_map::Entry::Occupied(mut entry) => match entry.get_mut() {
                Bucket::Many(ids) => ids.push(id),
                Bucket::One(existing) => {
                    let existing = *existing;
                    entry.insert(Bucket::Many(vec![existing, id]));
                }
            },
        }
        id
    }

    fn get(&self, id: u32) -> &str {
        let span = self.spans[id as usize];
        // Every span is an exact `&str` slice, so the bytes are valid UTF-8.
        std::str::from_utf8(&self.bytes[span.at as usize..(span.at + span.len) as usize])
            .expect("interned string stays valid UTF-8")
    }
}

/// Append-only text for values that are rarely or never repeated.
#[derive(Default)]
struct TextArena {
    bytes: Vec<u8>,
}

impl TextArena {
    fn push(&mut self, value: &str) -> Span {
        if value.is_empty() {
            return Span::NONE;
        }
        let span = Span {
            at: self.bytes.len() as u32,
            len: value.len() as u32,
        };
        self.bytes.extend_from_slice(value.as_bytes());
        span
    }

    fn get(&self, span: Span) -> Option<&str> {
        if !span.is_some() {
            return None;
        }
        std::str::from_utf8(&self.bytes[span.at as usize..(span.at + span.len) as usize]).ok()
    }
}

/// Fields that only a minority of elements carry, kept out of the hot row.
#[derive(Default, Clone)]
struct Extra {
    uuid: Option<String>,
    syscond: Option<String>,
    effective_syscond: Option<String>,
}

struct Row {
    kind: u32,
    dest: u32,
    path: u32,
    source_path: u32,
    short_name: u32,
    definition_parent: u32,
    definition_leaf: u32,
    value: Span,
    content_hash: u32,
    range: Range,
    extra: u32,
    flags: u16,
}

/// One file's elements in compact form.
pub(crate) struct ElementStore {
    uri: String,
    rows: Vec<Row>,
    strings: Strings,
    values: TextArena,
    extras: Vec<Extra>,
    kind_ids: [u32; 3],
    last_source: Option<(String, u32)>,
    last_definition_parent: Option<(String, u32)>,
    last_dest: Option<(String, u32)>,
}

impl ElementStore {
    fn new(uri: &str, elements: usize) -> Self {
        Self {
            uri: uri.to_string(),
            rows: Vec::with_capacity(elements),
            strings: Strings::default(),
            values: TextArena::default(),
            extras: Vec::new(),
            kind_ids: [u32::MAX; 3],
            last_source: None,
            last_definition_parent: None,
            last_dest: None,
        }
    }

    fn intern_kind(&mut self, kind: &str) -> u32 {
        let slot = match kind {
            "parameter" => Some(0),
            "container" => Some(1),
            "module" => Some(2),
            _ => None,
        };
        if let Some(slot) = slot {
            if self.kind_ids[slot] != u32::MAX {
                return self.kind_ids[slot];
            }
            let id = self.strings.intern(kind);
            self.kind_ids[slot] = id;
            return id;
        }
        self.strings.intern(kind)
    }

    fn intern_source(&mut self, value: &str) -> u32 {
        if let Some((cached, id)) = &self.last_source {
            if cached == value {
                return *id;
            }
        }
        let id = self.strings.intern(value);
        self.last_source = Some((value.to_string(), id));
        id
    }

    fn intern_definition_parent(&mut self, value: &str) -> u32 {
        if let Some((cached, id)) = &self.last_definition_parent {
            if cached == value {
                return *id;
            }
        }
        let id = self.strings.intern(value);
        self.last_definition_parent = Some((value.to_string(), id));
        id
    }

    fn intern_dest(&mut self, value: &str) -> u32 {
        if let Some((cached, id)) = &self.last_dest {
            if cached == value {
                return *id;
            }
        }
        let id = self.strings.intern(value);
        self.last_dest = Some((value.to_string(), id));
        id
    }

    fn shrink(&mut self) {
        self.rows.shrink_to_fit();
        self.strings.bytes.shrink_to_fit();
        self.strings.spans.shrink_to_fit();
        self.strings.index.shrink_to_fit();
        for ids in self.strings.index.values_mut() {
            if let Bucket::Many(ids) = ids {
                ids.shrink_to_fit();
            }
        }
        self.values.bytes.shrink_to_fit();
        self.extras.shrink_to_fit();
    }

    pub(crate) fn len(&self) -> usize {
        self.rows.len()
    }

    fn push(&mut self, element: IndexElement) {
        self.push_fields(super::builder::ElementFields {
            kind: &element.kind,
            path: element.path.as_deref(),
            source_path: element.source_path.as_deref(),
            short_name: element.short_name.as_deref(),
            definition_ref: element.definition_ref.as_deref(),
            definition_dest: element.definition_dest.as_deref(),
            uuid: element.uuid.as_deref(),
            value: element.value.as_deref(),
            syscond: element.syscond.as_deref(),
            effective_syscond: element.effective_syscond.as_deref(),
            content_hash: element.content_hash,
            file: &element.file,
            range: element.range,
        });
    }

    fn push_fields(&mut self, element: super::builder::ElementFields<'_>) {
        let mut flags = 0;
        let path = match element.path {
            Some(value) => {
                flags |= F_PATH;
                self.strings.intern(value)
            }
            None => 0,
        };
        let source_path = match element.source_path {
            Some(value) => {
                flags |= F_SOURCE;
                self.intern_source(value)
            }
            None => 0,
        };
        let short_name = match element.short_name {
            Some(value) => {
                flags |= F_SHORT;
                self.strings.intern(value)
            }
            None => 0,
        };
        let (definition_parent, definition_leaf) = match element.definition_ref {
            Some(value) => {
                flags |= F_DEFINITION;
                // AR paths repeat a short container prefix per element; split the
                // last segment so the shared prefix is interned once.
                match value.rfind('/') {
                    Some(slash) if slash + 1 < value.len() => (
                        self.intern_definition_parent(&value[..=slash]),
                        self.strings.intern(&value[slash + 1..]),
                    ),
                    _ => (self.strings.intern(value), 0),
                }
            }
            None => (0, 0),
        };
        let value = match element.value {
            Some(value) => {
                flags |= F_VALUE;
                self.values.push(value)
            }
            None => Span::NONE,
        };
        let dest = match element.definition_dest {
            Some(value) => {
                flags |= F_DEST;
                self.intern_dest(value)
            }
            None => 0,
        };
        let content_hash = match element.content_hash {
            Some(hash) => {
                flags |= F_HASH;
                hash
            }
            None => 0,
        };
        let extra = if element.uuid.is_some()
            || element.syscond.is_some()
            || element.effective_syscond.is_some()
        {
            flags |= F_EXTRA;
            let id = self.extras.len() as u32;
            self.extras.push(Extra {
                uuid: element.uuid.map(str::to_string),
                syscond: element.syscond.map(str::to_string),
                effective_syscond: element.effective_syscond.map(str::to_string),
            });
            id
        } else {
            0
        };
        let kind = self.intern_kind(element.kind);
        self.rows.push(Row {
            kind,
            dest,
            path,
            source_path,
            short_name,
            definition_parent,
            definition_leaf,
            value,
            content_hash,
            range: element.range,
            extra,
            flags,
        });
    }

    /// The raw `DEFINITION-REF` text of one row, reassembled from its shared
    /// prefix and leaf.
    pub(crate) fn definition_ref(&self, at: usize) -> Option<String> {
        let row = &self.rows[at];
        if row.flags & F_DEFINITION == 0 {
            return None;
        }
        let parent = self.strings.get(row.definition_parent);
        if row.definition_leaf == 0 {
            return Some(parent.to_string());
        }
        let mut value =
            String::with_capacity(parent.len() + self.strings.get(row.definition_leaf).len());
        value.push_str(parent);
        value.push_str(self.strings.get(row.definition_leaf));
        Some(value)
    }

    /// The element path of one row, when the element carries one.
    pub(crate) fn path_at(&self, at: usize) -> Option<&str> {
        let row = &self.rows[at];
        if row.flags & F_PATH == 0 {
            return None;
        }
        Some(self.strings.get(row.path))
    }

    pub(crate) fn kind_at(&self, at: usize) -> &str {
        self.strings.get(self.rows[at].kind)
    }

    pub(crate) fn range_at(&self, at: usize) -> Range {
        self.rows[at].range
    }

    pub(crate) fn element(&self, at: usize) -> IndexElement {
        let row = &self.rows[at];
        let extra = if row.flags & F_EXTRA != 0 {
            Some(&self.extras[row.extra as usize])
        } else {
            None
        };
        IndexElement {
            kind: self.strings.get(row.kind).to_string(),
            path: (row.flags & F_PATH != 0).then(|| self.strings.get(row.path).to_string()),
            source_path: (row.flags & F_SOURCE != 0)
                .then(|| self.strings.get(row.source_path).to_string()),
            short_name: (row.flags & F_SHORT != 0)
                .then(|| self.strings.get(row.short_name).to_string()),
            definition_ref: self.definition_ref(at),
            definition_dest: (row.flags & F_DEST != 0)
                .then(|| self.strings.get(row.dest).to_string()),
            uuid: extra.and_then(|extra| extra.uuid.clone()),
            value: self.values.get(row.value).map(str::to_string),
            syscond: extra.and_then(|extra| extra.syscond.clone()),
            effective_syscond: extra.and_then(|extra| extra.effective_syscond.clone()),
            content_hash: (row.flags & F_HASH != 0).then_some(row.content_hash),
            file: self.uri.clone(),
            range: row.range,
        }
    }

    /// Path-bearing elements, the only ones the path lookup indexes.
    pub(crate) fn path_elements(&self) -> Vec<IndexElement> {
        self.rows
            .iter()
            .enumerate()
            .filter(|(_, row)| row.flags & F_PATH != 0)
            .map(|(at, _)| self.element(at))
            .collect()
    }

    fn all_elements(&self) -> Vec<IndexElement> {
        (0..self.rows.len()).map(|at| self.element(at)).collect()
    }
}

/// One file's contribution in compact form.
pub(crate) struct StoredFile {
    pub(crate) uri: String,
    schema_release: Option<String>,
    packages: Vec<String>,
    line_starts: Vec<u32>,
    pub(crate) elements: ElementStore,
    pub(crate) references: Vec<IndexReference>,
    pub(crate) definitions: Vec<IndexDefinition>,
}

impl StoredFile {
    pub(crate) fn from_file(file: FileIndex) -> Self {
        let FileIndex {
            uri,
            schema_release,
            packages,
            line_starts,
            elements,
            references,
            definitions,
        } = file;
        let mut store = ElementStore::new(&uri, elements.len());
        for element in elements {
            store.push(element);
        }
        store.shrink();
        Self {
            uri,
            schema_release,
            packages,
            line_starts,
            elements: store,
            references,
            definitions,
        }
    }

    pub(crate) fn packages(&self) -> &[String] {
        &self.packages
    }

    /// Builds the store directly from a document, without materialising the
    /// owned `FileIndex` element list.
    pub(crate) fn from_text(uri: &str, text: &str) -> Self {
        let sink = StoredFileSink {
            store: ElementStore::new(uri, text.len() / 512),
        };
        let mut builder = super::builder::FileIndexBuilder::with_sink(uri, sink);
        builder.write(text);
        let (file, sink) = builder.finish_parts();
        let mut store = sink.store;
        store.shrink();
        Self {
            uri: file.uri,
            schema_release: file.schema_release,
            packages: file.packages,
            line_starts: file.line_starts,
            elements: store,
            references: file.references,
            definitions: file.definitions,
        }
    }

    /// The parse-output shape, materialised on demand.
    pub(crate) fn materialize(&self) -> FileIndex {
        FileIndex {
            uri: self.uri.clone(),
            schema_release: self.schema_release.clone(),
            packages: self.packages.clone(),
            line_starts: self.line_starts.clone(),
            elements: self.elements.all_elements(),
            references: self.references.clone(),
            definitions: self.definitions.clone(),
        }
    }

    /// A `FileIndex` with only the path-bearing elements, for the helpers that
    /// reason about target shape and range identity.
    pub(crate) fn path_view(&self) -> FileIndex {
        FileIndex {
            uri: self.uri.clone(),
            elements: self.elements.path_elements(),
            ..FileIndex::default()
        }
    }

    pub(crate) fn path_elements(&self) -> Vec<IndexElement> {
        self.elements.path_elements()
    }

    /// The stable key of the element at the target's own range, in declaration
    /// order. Equivalent to the `FileIndex` helper, without materialising rows.
    pub(crate) fn key_for_range_match(&self, target: &IndexElement) -> Option<String> {
        let target_path = target.path.as_deref()?;
        let mut ordinal = 0;
        for at in 0..self.elements.len() {
            let Some(path) = self.elements.path_at(at) else {
                continue;
            };
            if path != target_path || self.elements.kind_at(at) != target.kind {
                continue;
            }
            let range = self.elements.range_at(at);
            if range.start == target.range.start && range.end == target.range.end {
                return Some(format!(
                    "{}\u{1}{path}\u{1}{}\u{1}{ordinal}",
                    self.uri, target.kind
                ));
            }
            ordinal += 1;
        }
        None
    }
}

struct StoredFileSink {
    store: ElementStore,
}

impl super::builder::ElementSink for StoredFileSink {
    fn element(&mut self, fields: super::builder::ElementFields<'_>) {
        self.store.push_fields(fields);
    }
}

fn hash_bytes(value: &str) -> u64 {
    let mut hash = 0xcbf2_9ce4_8422_2325u64;
    for byte in value.bytes() {
        hash ^= byte as u64;
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

#[cfg(test)]
mod tests {
    use super::StoredFile;
    use crate::index::build_file_index;

    const CASES: &[(&str, &str)] = &[
        (
            "values",
            include_str!("../../../../src/test/fixtures/index/values.arxml"),
        ),
        (
            "module-def",
            include_str!("../../../../src/test/fixtures/index/module-def.arxml"),
        ),
        (
            "suffixes",
            include_str!("../../../../src/test/fixtures/suffixes.arxml"),
        ),
        (
            "cdata",
            include_str!("../../../../src/test/fixtures/editing/cdata.arxml"),
        ),
        (
            "crlf",
            include_str!("../../../../src/test/fixtures/editing/crlf.arxml"),
        ),
    ];

    /// The workspace build writes compact rows directly; it must produce the
    /// same contribution as the owned builder that the parity oracle checks.
    #[test]
    fn direct_store_matches_the_owned_model() {
        for (name, text) in CASES {
            let uri = format!("file:///{name}.arxml");
            let owned = build_file_index(&uri, text);
            let stored = StoredFile::from_text(&uri, text);
            assert_eq!(&stored.materialize(), &owned, "fixture {name}");
        }
    }
}
