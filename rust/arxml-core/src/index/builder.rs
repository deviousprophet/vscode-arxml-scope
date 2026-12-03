//! Streaming per-file index builder.
//!
//! A port of `src/core/index/indexBuilder.ts`. It consumes the tokenizer's
//! events and builds one `FileIndex` for a file. The TypeScript builder stays
//! the oracle: every output field, offset, hash and path rule here mirrors it.

use crate::ecuc::text::{decode_xml, schema_release_from, Range};

use super::model::{FileIndex, IndexDefinition, IndexElement, IndexReference};
use super::stream::{Attribute, Name, XmlEvent, XmlStreamParser};

const MODULE_VALUES: &str = "ECUC-MODULE-CONFIGURATION-VALUES";
const CONTAINER_VALUE: &str = "ECUC-CONTAINER-VALUE";
const MODULE_DEF: &str = "ECUC-MODULE-DEF";
const ENUM_DEF: &str = "ECUC-ENUMERATION-PARAM-DEF";
const ENUM_LITERAL_DEF: &str = "ECUC-ENUMERATION-LITERAL-DEF";

const TEXT_TAGS: &[&str] = &[
    "SHORT-NAME",
    "DEFINITION-REF",
    "UUID",
    "VALUE-REF",
    "TARGET-REF",
    "CONTEXT-ELEMENT-REF",
    "LOWER-LIMIT",
    "UPPER-LIMIT",
    "MIN",
    "MAX",
    "MIN-LENGTH",
    "MAX-LENGTH",
    "DEFAULT-VALUE",
    "DESTINATION-REF",
    "LOWER-MULTIPLICITY",
    "UPPER-MULTIPLICITY",
    "UPPER-MULTIPLICITY-INFINITE",
    "WITH-AUTO",
    "SW-SYSCOND",
    "L-2",
    "VALUE",
];

const FNV_OFFSET: u32 = 0x811c_9dc5;
const FNV_PRIME: u32 = 0x0100_0193;

fn hash_text(hash: u32, text: &str) -> u32 {
    let mut value = hash;
    if text.is_ascii() {
        for byte in text.bytes() {
            value = (value ^ u32::from(byte)).wrapping_mul(FNV_PRIME);
        }
        return value;
    }
    for unit in text.encode_utf16() {
        value = (value ^ u32::from(unit)).wrapping_mul(FNV_PRIME);
    }
    value
}

fn hash_unit(hash: u32, unit: u16) -> u32 {
    (hash ^ u32::from(unit)).wrapping_mul(FNV_PRIME)
}

/// Folds text through the same whitespace normalization as `normalize_space`
/// without building the normalized string.
fn hash_normalized_space(mut hash: u32, text: &str) -> u32 {
    if text.is_ascii() {
        let mut pending_space = false;
        for byte in text.bytes() {
            if crate::ecuc::text::is_xml_whitespace(byte) {
                if !pending_space {
                    hash = (hash ^ u32::from(b' ')).wrapping_mul(FNV_PRIME);
                    pending_space = true;
                }
            } else {
                hash = (hash ^ u32::from(byte)).wrapping_mul(FNV_PRIME);
                pending_space = false;
            }
        }
        return hash;
    }
    let mut pending_space = false;
    for character in text.chars() {
        if character.is_whitespace() {
            if !pending_space {
                hash = hash_text(hash, " ");
                pending_space = true;
            }
        } else {
            let mut units = [0u16; 2];
            for unit in character.encode_utf16(&mut units) {
                hash = hash_unit(hash, *unit);
            }
            pending_space = false;
        }
    }
    hash
}

fn hash_base36(hash: u32, mut value: u32) -> u32 {
    const DIGITS: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    if value == 0 {
        return hash_text(hash, "0");
    }
    let mut digits = [0u8; 7];
    let mut at = digits.len();
    while value > 0 {
        at -= 1;
        digits[at] = DIGITS[(value % 36) as usize];
        value /= 36;
    }
    hash_text(
        hash,
        std::str::from_utf8(&digits[at..]).expect("base36 digits are ASCII"),
    )
}

fn normalize_space(text: &str) -> String {
    let mut result = String::with_capacity(text.len());
    let mut in_space = false;
    for character in text.chars() {
        if character.is_whitespace() {
            if !in_space {
                result.push(' ');
                in_space = true;
            }
        } else {
            result.push(character);
            in_space = false;
        }
    }
    result
}

fn parse_true(text: &str) -> bool {
    text.eq_ignore_ascii_case("true")
}

#[derive(Clone, Debug, Default)]
struct DefinitionFields {
    description: Option<String>,
    default_value: Option<String>,
    lower_limit: Option<String>,
    upper_limit: Option<String>,
    min_value: Option<String>,
    max_value: Option<String>,
    min_length: Option<String>,
    max_length: Option<String>,
    lower_multiplicity: Option<String>,
    upper_multiplicity: Option<String>,
    upper_multiplicity_infinite: Option<bool>,
    destination_ref: Option<String>,
    destination_dest: Option<String>,
    with_auto: Option<bool>,
}

#[derive(Clone, Debug, Default)]
struct ReferenceFields {
    target_raw_path: Option<Box<str>>,
    target_dest: Option<Box<str>>,
    context_paths: Vec<String>,
}

struct Frame {
    name: Name,
    start: usize,
    text: String,
    hash: u32,
    /// The `DEST` attribute of this frame's text tag, when it has one.
    dest: Option<Box<str>>,
    short_name: Option<Box<str>>,
    definition_ref: Option<Box<str>>,
    definition_dest: Option<Box<str>>,
    uuid: Option<Box<str>>,
    syscond: Option<Box<str>>,
    definition: Option<Box<DefinitionFields>>,
    literals: Option<Vec<String>>,
    reference: Option<Box<ReferenceFields>>,
    value: Option<Box<str>>,
    /// Cache of this frame's AR path, shared by nested elements.
    resolved_path: Option<Box<str>>,
}

/// One element about to be recorded, with borrowed text.
///
/// The owned `IndexElement` model clones every string. Workspace builds do not
/// need those clones: they hand this view straight to a compact store. The
/// single-file/diagnostic path still materialises `IndexElement`s.
pub(crate) struct ElementFields<'a> {
    pub kind: &'a str,
    pub path: Option<&'a str>,
    pub source_path: Option<&'a str>,
    pub short_name: Option<&'a str>,
    pub definition_ref: Option<&'a str>,
    pub definition_dest: Option<&'a str>,
    pub uuid: Option<&'a str>,
    pub value: Option<&'a str>,
    pub syscond: Option<&'a str>,
    pub effective_syscond: Option<&'a str>,
    pub content_hash: Option<u32>,
    pub file: &'a str,
    pub range: Range,
}

/// Where the builder records elements. Workspace builds write compact rows;
/// the diagnostic build collects the owned `FileIndex` model.
pub(crate) trait ElementSink {
    fn element(&mut self, fields: ElementFields<'_>);
}

/// The owned element list for [`build_file_index`].
#[derive(Default)]
pub(crate) struct FileElements {
    elements: Vec<IndexElement>,
}

impl ElementSink for FileElements {
    fn element(&mut self, fields: ElementFields<'_>) {
        self.elements.push(IndexElement {
            kind: fields.kind.to_string(),
            path: fields
                .path
                .filter(|value| !value.is_empty())
                .map(str::to_string),
            source_path: fields.source_path.map(str::to_string),
            short_name: fields.short_name.map(str::to_string),
            definition_ref: fields.definition_ref.map(str::to_string),
            definition_dest: fields.definition_dest.map(str::to_string),
            uuid: fields.uuid.map(str::to_string),
            value: fields.value.map(str::to_string),
            syscond: fields.syscond.map(str::to_string),
            effective_syscond: fields.effective_syscond.map(str::to_string),
            content_hash: fields.content_hash,
            file: fields.file.to_string(),
            range: fields.range,
        });
    }
}

/// Builds one `FileIndex` from chunk writes or one complete string.
pub(crate) struct FileIndexBuilder<S = FileElements> {
    parser: XmlStreamParser,
    state: BuilderState<S>,
}

impl FileIndexBuilder<FileElements> {
    pub(crate) fn new(uri: &str) -> Self {
        Self::with_sink(uri, FileElements::default())
    }

    /// Ends the stream and returns the completed contribution.
    pub(crate) fn finish(self) -> FileIndex {
        let (mut file, sink) = self.finish_parts();
        file.elements = sink.elements;
        file
    }
}

impl<S: ElementSink> FileIndexBuilder<S> {
    pub(crate) fn with_sink(uri: &str, sink: S) -> Self {
        Self {
            parser: XmlStreamParser::new(),
            state: BuilderState::new(uri, sink),
        }
    }

    /// Feeds one decoded text chunk.
    pub(crate) fn write(&mut self, chunk: &str) {
        self.state.line_starts.write(chunk);
        let Self { parser, state } = self;
        parser.write(chunk, &mut |event| state.handle_event(event));
    }

    /// Ends the stream and returns the non-element contribution plus the sink.
    pub(crate) fn finish_parts(self) -> (FileIndex, S) {
        let Self {
            mut parser,
            mut state,
        } = self;
        parser.end(&mut |event| state.handle_event(event));
        state.finish()
    }
}

/// Parser-independent builder state. Keeping it separate from the parser lets
/// the parser hand borrowed events straight to the event handler.
struct BuilderState<S> {
    stack: Vec<Frame>,
    file: FileIndex,
    line_starts: LineStartsBuilder,
    last_end: usize,
    sink: S,
}

impl<S: ElementSink> BuilderState<S> {
    fn new(uri: &str, sink: S) -> Self {
        Self {
            stack: Vec::new(),
            file: FileIndex {
                uri: uri.to_string(),
                ..FileIndex::default()
            },
            line_starts: LineStartsBuilder::new(),
            last_end: 0,
            sink,
        }
    }

    fn finish(mut self) -> (FileIndex, S) {
        let end = self.last_end;
        while let Some(frame) = self.stack.pop() {
            self.finish_frame(frame, end);
        }
        self.file.line_starts = self.line_starts.finish();
        (self.file, self.sink)
    }

    fn handle_event(&mut self, event: XmlEvent<'_>) {
        match event {
            XmlEvent::Open {
                name,
                attrs,
                offset,
            } => {
                self.record_document_attributes(&name, attrs);
                let frame = new_frame(name, attrs, offset);
                self.stack.push(frame);
            }
            XmlEvent::Close { name, offset } => self.close(&name, offset),
            XmlEvent::Text { text, .. } => {
                if let Some(frame) = self.stack.last_mut() {
                    if TEXT_TAGS.contains(&frame.name.as_str()) {
                        frame.text.push_str(&text);
                    }
                }
            }
        }
    }

    fn record_document_attributes(&mut self, name: &str, attrs: &[Attribute<'_>]) {
        if name != "AUTOSAR" {
            return;
        }
        let schema_location = attrs
            .iter()
            .rev()
            .find(|attr| attr.name == "schemaLocation")
            .map(|attr| attr.value)
            .unwrap_or("");
        if let Some(release) = schema_release_from(schema_location) {
            self.file.schema_release = Some(release);
        }
    }

    fn close(&mut self, name: &str, offset: usize) {
        self.last_end = offset;
        if let Some(at) = self.stack.iter().rposition(|frame| frame.name == name) {
            self.close_from(at, offset);
        }
    }

    /// Finishes the frames from `at` upwards, innermost first.
    fn close_from(&mut self, at: usize, offset: usize) {
        while self.stack.len() > at {
            let frame = self.stack.pop().expect("frame above the close index");
            self.finish_frame(frame, offset);
        }
    }

    fn finish_frame(&mut self, frame: Frame, end: usize) {
        if TEXT_TAGS.contains(&frame.name.as_str()) {
            self.finish_text_frame(frame);
            return;
        }
        let range = Range {
            start: frame.start as u32,
            end: end as u32,
        };
        self.record_frame(&frame, range);
        self.inherit_hash(&frame);
    }

    /// Decodes a text tag's body, folds it into the parent hash and attaches it.
    fn finish_text_frame(&mut self, mut frame: Frame) {
        let raw = std::mem::take(&mut frame.text);
        let text = if raw.contains('&') {
            decode_xml(&raw).trim().to_string()
        } else {
            let trimmed = raw.trim();
            if trimmed.len() == raw.len() {
                raw
            } else {
                trimmed.to_string()
            }
        };
        if let Some(parent) = self.stack.last_mut() {
            if frame.name != "UUID" {
                parent.hash = hash_text(parent.hash, "\u{1}");
                parent.hash = hash_text(parent.hash, &frame.name);
                parent.hash = hash_text(parent.hash, "=");
                parent.hash = hash_normalized_space(parent.hash, &text);
            }
        }
        self.attach_text(frame, text);
    }

    fn record_frame(&mut self, frame: &Frame, range: Range) {
        if self.record_definition_frame(frame, range) {
            return;
        }
        self.record_value_frame(frame, range);
    }

    /// Records package/definition frames; false when the frame is a value element.
    fn record_definition_frame(&mut self, frame: &Frame, range: Range) -> bool {
        if frame.name == "AR-PACKAGE" {
            self.record_package(frame);
            return true;
        }
        if frame.name == ENUM_LITERAL_DEF {
            self.record_enum_literal(frame);
            return true;
        }
        if is_definition_kind(&frame.name) {
            self.push_definition(frame, range);
            return true;
        }
        false
    }

    fn record_package(&mut self, frame: &Frame) {
        let packages = self.package_chain(&self.stack);
        let mut parts: Vec<Option<&str>> = packages.iter().copied().map(Some).collect();
        parts.push(frame.short_name.as_deref());
        if let Some(path) = join_path(&parts) {
            if !self.file.packages.contains(&path) {
                self.file.packages.push(path);
            }
        }
    }

    fn record_value_frame(&mut self, frame: &Frame, range: Range) {
        if is_container_values(&frame.name) {
            self.push_element(frame, range);
            return;
        }
        if is_parameter_values(&frame.name) {
            self.push_parameter_value(frame, range);
            return;
        }
        if is_reference_values(&frame.name) {
            self.push_reference_value(frame, range);
        }
    }

    /// `attrs` are read on the text element itself, so the parent carries them.
    fn push_element(&mut self, frame: &Frame, range: Range) {
        let kind = if frame.name == MODULE_VALUES {
            "module"
        } else {
            "container"
        };
        let path = self.path_for(frame, &self.stack);
        let effective = effective_syscond(frame, &self.stack);
        let content_hash = is_path_element(kind).then_some(frame.hash);
        self.sink.element(ElementFields {
            kind,
            path: path.as_deref().filter(|path| !path.is_empty()),
            source_path: None,
            short_name: frame.short_name.as_deref(),
            definition_ref: frame.definition_ref.as_deref(),
            definition_dest: frame.definition_dest.as_deref(),
            uuid: frame.uuid.as_deref(),
            value: None,
            syscond: frame.syscond.as_deref(),
            effective_syscond: effective.as_deref(),
            content_hash,
            file: &self.file.uri,
            range,
        });
    }

    fn push_parameter_value(&mut self, frame: &Frame, range: Range) {
        let container = self.ensure_container_path();
        let source_path = container.and_then(|at| self.stack[at].resolved_path.as_deref());
        let effective = effective_syscond(frame, &self.stack);
        self.sink.element(ElementFields {
            kind: "parameter",
            path: None,
            source_path,
            short_name: None,
            definition_ref: frame.definition_ref.as_deref(),
            definition_dest: frame.definition_dest.as_deref(),
            uuid: frame.uuid.as_deref(),
            value: frame.value.as_deref(),
            syscond: frame.syscond.as_deref(),
            effective_syscond: effective.as_deref(),
            content_hash: None,
            file: &self.file.uri,
            range,
        });
    }

    fn push_reference_value(&mut self, frame: &Frame, range: Range) {
        let source_path = self.container_path();
        let fields = frame.reference.as_deref();
        let mut reference = IndexReference {
            kind: "reference".to_string(),
            definition_ref: frame.definition_ref.as_deref().map(str::to_string),
            definition_dest: frame.definition_dest.as_deref().map(str::to_string),
            source_path: None,
            short_name: frame.short_name.as_deref().map(str::to_string),
            uuid: frame.uuid.as_deref().map(str::to_string),
            target_raw_path: fields
                .and_then(|fields| fields.target_raw_path.as_deref())
                .map(str::to_string),
            target_dest: fields
                .and_then(|fields| fields.target_dest.as_deref())
                .map(str::to_string),
            context_paths: fields
                .map(|fields| fields.context_paths.clone())
                .unwrap_or_default(),
            syscond: None,
            effective_syscond: None,
            file: self.file.uri.clone(),
            range,
        };
        if let Some(syscond) = &frame.syscond {
            reference.syscond = Some(syscond.as_ref().to_string());
        }
        if let Some(path) = source_path.filter(|path| !path.is_empty()) {
            reference.source_path = Some(path);
        }
        reference.effective_syscond = effective_syscond(frame, &self.stack);
        self.file.references.push(reference);
    }

    fn push_definition(&mut self, frame: &Frame, range: Range) {
        let Some(path) = self.definition_path(frame, &self.stack) else {
            return;
        };
        let Some(short_name) = frame
            .short_name
            .as_deref()
            .filter(|name| !name.is_empty())
            .map(str::to_string)
        else {
            return;
        };
        let fields = frame.definition.as_deref().cloned().unwrap_or_default();
        let literals = match frame.literals.as_deref() {
            Some(literals) if !literals.is_empty() => Some(literals.to_vec()),
            _ => None,
        };
        self.file.definitions.push(IndexDefinition {
            path,
            kind: frame.name.as_str().to_string(),
            short_name,
            description: fields.description,
            default_value: fields.default_value,
            lower_limit: fields.lower_limit,
            upper_limit: fields.upper_limit,
            min_value: fields.min_value,
            max_value: fields.max_value,
            min_length: fields.min_length,
            max_length: fields.max_length,
            lower_multiplicity: fields.lower_multiplicity,
            upper_multiplicity: fields.upper_multiplicity,
            upper_multiplicity_infinite: fields.upper_multiplicity_infinite,
            destination_ref: fields.destination_ref,
            destination_dest: fields.destination_dest,
            with_auto: fields.with_auto,
            literals,
            file: self.file.uri.clone(),
            range,
        });
    }

    fn path_for(&self, frame: &Frame, ancestors: &[Frame]) -> Option<String> {
        let packages = self.package_chain(ancestors);
        if frame.name == MODULE_VALUES {
            let mut parts: Vec<Option<&str>> = packages.iter().copied().map(Some).collect();
            parts.push(frame.short_name.as_deref());
            return join_path(&parts);
        }
        let module = self
            .nearest(ancestors, |candidate| candidate.name == MODULE_VALUES)
            .and_then(|index| ancestors[index].short_name.as_deref());
        let containers = ancestors
            .iter()
            .filter(|candidate| candidate.name == CONTAINER_VALUE)
            .filter_map(|candidate| candidate.short_name.as_deref())
            .filter(|name| !name.is_empty());
        let mut parts: Vec<Option<&str>> = packages.iter().copied().map(Some).collect();
        parts.push(module);
        parts.extend(containers.map(Some));
        parts.push(frame.short_name.as_deref());
        join_path(&parts)
    }

    fn definition_path(&self, frame: &Frame, ancestors: &[Frame]) -> Option<String> {
        let packages = self.package_chain(ancestors);
        let parents = ancestors
            .iter()
            .filter(|candidate| candidate.name == MODULE_DEF || is_container_def(&candidate.name))
            .filter_map(|candidate| candidate.short_name.as_deref())
            .filter(|name| !name.is_empty());
        let mut parts: Vec<Option<&str>> = packages.iter().copied().map(Some).collect();
        parts.extend(parents.map(Some));
        parts.push(frame.short_name.as_deref());
        join_path(&parts)
    }

    fn ensure_container_path(&mut self) -> Option<usize> {
        let at = self
            .stack
            .iter()
            .rposition(|candidate| candidate.name == CONTAINER_VALUE)
            .or_else(|| {
                self.stack
                    .iter()
                    .rposition(|candidate| candidate.name == MODULE_VALUES)
            })?;
        if self.stack[at].resolved_path.is_none() {
            let path = {
                let (ancestors, frames) = self.stack.split_at(at);
                self.path_for(&frames[0], ancestors)
            };
            self.stack[at].resolved_path = path.map(String::into_boxed_str);
        }
        Some(at)
    }

    fn container_path(&mut self) -> Option<String> {
        let at = self.ensure_container_path()?;
        self.stack[at].resolved_path.as_deref().map(str::to_string)
    }

    fn package_chain<'a>(&self, ancestors: &'a [Frame]) -> Vec<&'a str> {
        ancestors
            .iter()
            .filter(|candidate| candidate.name == "AR-PACKAGE")
            .filter_map(|candidate| candidate.short_name.as_deref())
            .filter(|name| !name.is_empty())
            .collect()
    }

    fn inherit_hash(&mut self, frame: &Frame) {
        if let Some(parent) = self.stack.last_mut() {
            parent.hash = hash_text(parent.hash, "\u{2}");
            parent.hash = hash_base36(parent.hash, frame.hash);
        }
    }

    fn nearest<F>(&self, frames: &[Frame], predicate: F) -> Option<usize>
    where
        F: Fn(&Frame) -> bool,
    {
        frames.iter().rposition(predicate)
    }

    fn attach_text(&mut self, mut frame: Frame, text: String) {
        match frame.name.as_str() {
            "SHORT-NAME" => {
                if let Some(parent) = self.stack.last_mut() {
                    if knows_short_name(&parent.name) {
                        parent.short_name = Some(text.into_boxed_str());
                    }
                }
            }
            "DEFINITION-REF" => {
                if let Some(parent) = self.stack.last_mut() {
                    if is_definition_owner(&parent.name) {
                        parent.definition_ref = Some(text.into_boxed_str());
                        if let Some(dest) = frame.dest.take() {
                            parent.definition_dest = Some(dest);
                        }
                    }
                }
            }
            "UUID" => {
                if let Some(parent) = self.stack.last_mut() {
                    if is_definition_owner(&parent.name) {
                        parent.uuid = Some(text.into_boxed_str());
                    }
                }
            }
            "VALUE-REF" | "TARGET-REF" => {
                if let Some(at) = self.nearest(&self.stack, is_reference_value) {
                    let parent = &mut self.stack[at];
                    let fields = parent.reference.get_or_insert_default();
                    fields.target_raw_path = Some(text.into_boxed_str());
                    fields.target_dest = frame.dest.take();
                }
            }
            "CONTEXT-ELEMENT-REF" => {
                if let Some(at) = self.nearest(&self.stack, is_reference_value) {
                    self.stack[at]
                        .reference
                        .get_or_insert_default()
                        .context_paths
                        .push(text);
                }
            }
            "DESTINATION-REF" => {
                if let Some(at) = self.nearest(&self.stack, is_definition_frame) {
                    let parent = &mut self.stack[at];
                    set_definition_field(parent, &frame.name, &text);
                    if let Some(dest) = frame.dest.take() {
                        parent.definition.get_or_insert_default().destination_dest =
                            Some(dest.into());
                    }
                }
            }
            "VALUE" => {
                if let Some(parent) = self.stack.last_mut() {
                    if is_parameter_values(&parent.name) {
                        parent.value = Some(text.into_boxed_str());
                    }
                }
            }
            "SW-SYSCOND" => {
                if let Some(at) = self.nearest(&self.stack, owns_syscond) {
                    let parent = &mut self.stack[at];
                    parent.syscond = Some(
                        append_syscond(parent.syscond.as_deref(), &normalize_space(&text))
                            .into_boxed_str(),
                    );
                }
            }
            "WITH-AUTO" => {
                if let Some(parent) = self.stack.last_mut() {
                    if is_definition_kind(&parent.name) {
                        parent.definition.get_or_insert_default().with_auto =
                            Some(parse_true(&text));
                    }
                }
            }
            "L-2" => {
                if let Some(at) = self.nearest(&self.stack, is_description_owner) {
                    set_definition_field(&mut self.stack[at], &frame.name, &text);
                }
            }
            "LOWER-LIMIT"
            | "UPPER-LIMIT"
            | "MIN"
            | "MAX"
            | "MIN-LENGTH"
            | "MAX-LENGTH"
            | "DEFAULT-VALUE"
            | "LOWER-MULTIPLICITY"
            | "UPPER-MULTIPLICITY"
            | "UPPER-MULTIPLICITY-INFINITE" => {
                if let Some(parent) = self.stack.last_mut() {
                    if is_definition_frame(parent) {
                        set_definition_field(parent, &frame.name, &text);
                    }
                }
            }
            _ => {}
        }
    }

    fn record_enum_literal(&mut self, frame: &Frame) {
        let Some(at) = self.nearest(&self.stack, is_enum_definition) else {
            return;
        };
        if let Some(short_name) = frame.short_name.as_deref().filter(|name| !name.is_empty()) {
            self.stack[at]
                .literals
                .get_or_insert_default()
                .push(short_name.to_string());
        }
    }
}

fn new_frame(name: Name, attrs: &[Attribute<'_>], offset: usize) -> Frame {
    let mut hash = hash_text(FNV_OFFSET, "<");
    hash = hash_text(hash, &name);
    if let [only] = attrs {
        if only.name != "UUID" {
            hash = hash_text(hash, only.name);
            hash = hash_text(hash, "=");
            hash = hash_text(hash, only.value);
        }
    } else if attrs.len() > 1 {
        let mut ordered: Vec<&Attribute<'_>> =
            attrs.iter().filter(|attr| attr.name != "UUID").collect();
        ordered.sort_by(|left, right| left.name.cmp(right.name));
        for (index, attr) in ordered.iter().enumerate() {
            if index > 0 {
                hash = hash_text(hash, "\u{1}");
            }
            hash = hash_text(hash, attr.name);
            hash = hash_text(hash, "=");
            hash = hash_text(hash, attr.value);
        }
    }
    let uuid = if can_own_uuid(&name) {
        attribute(attrs, "UUID").map(String::into_boxed_str)
    } else {
        None
    };
    let dest = attribute(attrs, "DEST")
        .filter(|dest| !dest.is_empty())
        .map(String::into_boxed_str);
    Frame {
        name,
        start: offset,
        text: String::new(),
        hash,
        dest,
        short_name: None,
        definition_ref: None,
        definition_dest: None,
        uuid,
        syscond: None,
        definition: None,
        literals: None,
        reference: None,
        value: None,
        resolved_path: None,
    }
}

fn attribute(attrs: &[Attribute<'_>], name: &str) -> Option<String> {
    attrs
        .iter()
        .find(|attr| attr.name == name)
        .map(|attr| attr.value.to_string())
}

fn is_path_element(kind: &str) -> bool {
    kind == "module" || kind == "container"
}

fn knows_short_name(name: &str) -> bool {
    is_value_element(name)
        || name == ENUM_LITERAL_DEF
        || knows_definition(name)
        || is_definition_kind(name)
}

fn is_value_element(name: &str) -> bool {
    name == "AR-PACKAGE" || name == MODULE_VALUES || name == CONTAINER_VALUE
}

fn can_own_uuid(name: &str) -> bool {
    name == "AR-PACKAGE"
        || name == ENUM_LITERAL_DEF
        || knows_definition(name)
        || is_definition_kind(name)
}

fn knows_definition(name: &str) -> bool {
    name == MODULE_VALUES
        || name == CONTAINER_VALUE
        || is_parameter_values(name)
        || is_reference_values(name)
}

fn is_structural_definition(name: &str) -> bool {
    name == MODULE_DEF || is_container_def(name)
}

fn is_param_definition(name: &str) -> bool {
    is_ecuc_param_def(name)
        || name.ends_with("-REFERENCE-DEF")
        || name == "ECUC-FUNCTION-NAME-DEF"
        || name == "ECUC-LINKER-SYMBOL-DEF"
}

fn is_ecuc_param_def(name: &str) -> bool {
    let Some(rest) = name.strip_prefix("ECUC-") else {
        return false;
    };
    let Some(body) = rest.strip_suffix("-PARAM-DEF") else {
        return false;
    };
    !body.is_empty()
        && body.chars().all(|character| {
            character.is_ascii_uppercase() || character.is_ascii_digit() || character == '-'
        })
}

fn is_definition_kind(name: &str) -> bool {
    is_structural_definition(name) || is_param_definition(name)
}

fn is_container_def(name: &str) -> bool {
    name.ends_with("-CONTAINER-DEF")
}

fn is_definition_owner(name: &str) -> bool {
    knows_definition(name) || is_definition_kind(name)
}

fn is_container_values(name: &str) -> bool {
    name == MODULE_VALUES || name == CONTAINER_VALUE
}

fn is_parameter_values(name: &str) -> bool {
    matches!(
        name,
        "ECUC-NUMERICAL-PARAM-VALUE" | "ECUC-TEXTUAL-PARAM-VALUE"
    )
}

fn is_reference_values(name: &str) -> bool {
    matches!(
        name,
        "ECUC-REFERENCE-VALUE" | "ECUC-INSTANCE-REFERENCE-VALUE"
    )
}

fn is_reference_value(frame: &Frame) -> bool {
    is_reference_values(&frame.name)
}

fn is_definition_frame(frame: &Frame) -> bool {
    is_definition_kind(&frame.name)
}

fn is_enum_definition(frame: &Frame) -> bool {
    frame.name == ENUM_DEF
}

fn is_description_owner(frame: &Frame) -> bool {
    is_definition_kind(&frame.name) || frame.name == ENUM_LITERAL_DEF
}

fn owns_syscond(frame: &Frame) -> bool {
    frame.name == MODULE_VALUES
        || frame.name == CONTAINER_VALUE
        || is_parameter_values(&frame.name)
        || is_reference_values(&frame.name)
}

/// Own guard plus every open ancestor's, joined in document order.
fn effective_syscond(frame: &Frame, ancestors: &[Frame]) -> Option<String> {
    let mut guards: Vec<&str> = ancestors
        .iter()
        .filter_map(|ancestor| ancestor.syscond.as_deref())
        .collect();
    if let Some(syscond) = frame.syscond.as_deref() {
        guards.push(syscond);
    }
    if guards.is_empty() {
        None
    } else {
        Some(guards.join(" && "))
    }
}

fn append_syscond(current: Option<&str>, guard: &str) -> String {
    match current {
        Some(current) => format!("{current} && {guard}"),
        None => guard.to_string(),
    }
}

fn set_definition_field(frame: &mut Frame, tag: &str, text: &str) {
    let definition = frame.definition.get_or_insert_default();
    match tag {
        "LOWER-LIMIT" => definition.lower_limit = Some(text.to_string()),
        "UPPER-LIMIT" => definition.upper_limit = Some(text.to_string()),
        "MIN" => definition.min_value = Some(text.to_string()),
        "MAX" => definition.max_value = Some(text.to_string()),
        "MIN-LENGTH" => definition.min_length = Some(text.to_string()),
        "MAX-LENGTH" => definition.max_length = Some(text.to_string()),
        "DEFAULT-VALUE" => definition.default_value = Some(text.to_string()),
        "DESTINATION-REF" => definition.destination_ref = Some(text.to_string()),
        "LOWER-MULTIPLICITY" => definition.lower_multiplicity = Some(text.to_string()),
        "UPPER-MULTIPLICITY" => definition.upper_multiplicity = Some(text.to_string()),
        "UPPER-MULTIPLICITY-INFINITE" => {
            definition.upper_multiplicity_infinite = Some(parse_true(text))
        }
        "L-2" => {
            definition
                .description
                .get_or_insert_with(|| text.to_string());
        }
        _ => {}
    }
}

fn join_path(parts: &[Option<&str>]) -> Option<String> {
    let clean: Vec<&str> = parts
        .iter()
        .filter_map(|part| *part)
        .filter(|part| !part.is_empty())
        .collect();
    if clean.is_empty() {
        None
    } else {
        Some(format!("/{}", clean.join("/")))
    }
}

/// Collects line starts from streamed chunks without retaining the text.
struct LineStartsBuilder {
    starts: Vec<u32>,
    offset: usize,
    pending_cr: Option<usize>,
}

impl LineStartsBuilder {
    fn new() -> Self {
        Self {
            starts: vec![0],
            offset: 0,
            pending_cr: None,
        }
    }

    fn write(&mut self, chunk: &str) {
        if chunk.is_ascii() {
            for (at, byte) in chunk.bytes().enumerate() {
                if let Some(pending) = self.pending_cr.take() {
                    if byte == b'\n' {
                        self.starts.push((self.offset + at + 1) as u32);
                        continue;
                    }
                    self.starts.push((pending + 1) as u32);
                }
                if byte == b'\r' {
                    self.pending_cr = Some(self.offset + at);
                } else if byte == b'\n' {
                    self.starts.push((self.offset + at + 1) as u32);
                }
            }
            self.offset += chunk.len();
            return;
        }
        let mut utf16_at = 0;
        for character in chunk.chars() {
            self.write_character(character, utf16_at);
            utf16_at += character.len_utf16();
        }
        self.offset += utf16_at;
    }

    /// Consumes a pending CR first, then records the current line break.
    fn write_character(&mut self, character: char, at: usize) {
        if self.consume_pending_cr(character, at) {
            return;
        }
        self.record_break(character, at);
    }

    fn consume_pending_cr(&mut self, character: char, at: usize) -> bool {
        let Some(pending) = self.pending_cr else {
            return false;
        };
        self.pending_cr = None;
        if character == '\n' {
            self.starts.push((self.offset + at + 1) as u32);
            true
        } else {
            self.starts.push((pending + 1) as u32);
            false
        }
    }

    fn record_break(&mut self, character: char, at: usize) {
        if character == '\r' {
            self.pending_cr = Some(self.offset + at);
        } else if character == '\n' {
            self.starts.push((self.offset + at + 1) as u32);
        }
    }

    fn finish(mut self) -> Vec<u32> {
        if let Some(pending) = self.pending_cr.take() {
            self.starts.push((pending + 1) as u32);
        }
        self.starts
    }
}

/// Indexes one complete document. Convenience for tests and small callers.
pub fn build_file_index(uri: &str, text: &str) -> FileIndex {
    let mut builder = FileIndexBuilder::new(uri);
    builder.write(text);
    builder.finish()
}

/// Indexes one document supplied in explicit chunks.
pub fn build_file_index_chunked(uri: &str, chunks: &[&str]) -> FileIndex {
    let mut builder = FileIndexBuilder::new(uri);
    for chunk in chunks {
        builder.write(chunk);
    }
    builder.finish()
}
