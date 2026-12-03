//! Streaming per-file index builder.
//!
//! A port of `src/core/index/indexBuilder.ts`. It consumes the tokenizer's
//! events and builds one `FileIndex` for a file. The TypeScript builder stays
//! the oracle: every output field, offset, hash and path rule here mirrors it.

use crate::ecuc::text::{decode_xml, schema_release_from, Range};

use super::model::{FileIndex, IndexDefinition, IndexElement, IndexReference};
use super::stream::{Name, XmlEvent, XmlStreamParser};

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

#[derive(Clone, Debug)]
struct Frame {
    name: Name,
    start: usize,
    text: String,
    hash: u32,
    attrs: Option<Vec<(String, String)>>,
    short_name: Option<String>,
    definition_ref: Option<String>,
    definition_dest: Option<String>,
    uuid: Option<String>,
    syscond: Option<String>,
    definition: Option<DefinitionFields>,
    literals: Vec<String>,
    target_raw_path: Option<String>,
    target_dest: Option<String>,
    context_paths: Vec<String>,
    value: Option<String>,
    /// Cache of this frame's AR path, shared by nested elements.
    resolved_path: Option<String>,
}

/// Builds one `FileIndex` from chunk writes or one complete string.
pub struct FileIndexBuilder {
    parser: XmlStreamParser,
    stack: Vec<Frame>,
    file: FileIndex,
    line_starts: LineStartsBuilder,
    last_end: usize,
}

impl FileIndexBuilder {
    pub fn new(uri: &str) -> Self {
        Self {
            parser: XmlStreamParser::new(),
            stack: Vec::new(),
            file: FileIndex {
                uri: uri.to_string(),
                ..FileIndex::default()
            },
            line_starts: LineStartsBuilder::new(),
            last_end: 0,
        }
    }

    /// Feeds one decoded text chunk.
    pub fn write(&mut self, chunk: &str) {
        self.line_starts.write(chunk);
        self.parser.write(chunk);
        self.drain_events();
    }

    /// Ends the stream and returns the completed contribution.
    pub fn finish(mut self) -> FileIndex {
        self.parser.end();
        self.drain_events();
        let end = self.last_end;
        while let Some(frame) = self.stack.pop() {
            self.finish_frame(frame, end);
        }
        self.file.line_starts = self.line_starts.finish();
        self.file
    }

    fn drain_events(&mut self) {
        for event in self.parser.drain() {
            self.handle_event(event);
        }
    }

    fn handle_event(&mut self, event: XmlEvent) {
        match event {
            XmlEvent::Open {
                name,
                attrs,
                offset,
            } => {
                self.record_document_attributes(&name, &attrs);
                let frame = new_frame(name, &attrs, offset);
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

    fn record_document_attributes(&mut self, name: &str, attrs: &[(String, String)]) {
        if name != "AUTOSAR" {
            return;
        }
        let schema_location = attrs
            .iter()
            .rev()
            .find(|(key, _)| key == "schemaLocation")
            .map(|(_, value)| value.as_str())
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
        let closing = self.stack.split_off(at);
        for frame in closing.into_iter().rev() {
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
    fn finish_text_frame(&mut self, frame: Frame) {
        let decoded = if frame.text.contains('&') {
            std::borrow::Cow::Owned(decode_xml(&frame.text))
        } else {
            std::borrow::Cow::Borrowed(frame.text.as_str())
        };
        let text = decoded.trim();
        if let Some(parent) = self.stack.last_mut() {
            if frame.name != "UUID" {
                parent.hash = hash_text(parent.hash, "\u{1}");
                parent.hash = hash_text(parent.hash, &frame.name);
                parent.hash = hash_text(parent.hash, "=");
                parent.hash = hash_normalized_space(parent.hash, text);
            }
        }
        self.attach_text(&frame, text);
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
        let mut element = IndexElement {
            kind: kind.to_string(),
            path: None,
            source_path: None,
            short_name: None,
            definition_ref: None,
            definition_dest: None,
            uuid: None,
            value: None,
            syscond: None,
            effective_syscond: None,
            content_hash: None,
            file: self.file.uri.clone(),
            range,
        };
        let path = self.path_for(frame, &self.stack);
        with_element_path(&mut element, frame, path);
        with_element_metadata(&mut element, frame);
        element.effective_syscond = effective_syscond(frame, &self.stack);
        self.file.elements.push(element);
    }

    fn push_parameter_value(&mut self, frame: &Frame, range: Range) {
        let source_path = self.container_path();
        let mut element = IndexElement {
            kind: "parameter".to_string(),
            path: None,
            source_path,
            short_name: None,
            definition_ref: frame.definition_ref.clone(),
            definition_dest: frame.definition_dest.clone(),
            uuid: None,
            value: None,
            syscond: None,
            effective_syscond: None,
            content_hash: None,
            file: self.file.uri.clone(),
            range,
        };
        if let Some(uuid) = &frame.uuid {
            element.uuid = Some(uuid.clone());
        }
        if let Some(value) = &frame.value {
            element.value = Some(value.clone());
        }
        if let Some(syscond) = &frame.syscond {
            element.syscond = Some(syscond.clone());
        }
        element.effective_syscond = effective_syscond(frame, &self.stack);
        self.file.elements.push(element);
    }

    fn push_reference_value(&mut self, frame: &Frame, range: Range) {
        let source_path = self.container_path();
        let mut reference = IndexReference {
            kind: "reference".to_string(),
            definition_ref: frame.definition_ref.clone(),
            definition_dest: frame.definition_dest.clone(),
            source_path: None,
            short_name: frame.short_name.clone(),
            uuid: frame.uuid.clone(),
            target_raw_path: frame.target_raw_path.clone(),
            target_dest: frame.target_dest.clone(),
            context_paths: frame.context_paths.clone(),
            syscond: None,
            effective_syscond: None,
            file: self.file.uri.clone(),
            range,
        };
        if let Some(syscond) = &frame.syscond {
            reference.syscond = Some(syscond.clone());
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
        let Some(short_name) = frame.short_name.clone().filter(|name| !name.is_empty()) else {
            return;
        };
        let fields = frame.definition.clone().unwrap_or_default();
        let literals = if frame.literals.is_empty() {
            None
        } else {
            Some(frame.literals.clone())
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

    fn container_path(&mut self) -> Option<String> {
        let at = self
            .stack
            .iter()
            .rposition(|candidate| candidate.name == CONTAINER_VALUE)
            .or_else(|| {
                self.stack
                    .iter()
                    .rposition(|candidate| candidate.name == MODULE_VALUES)
            })?;
        if let Some(path) = &self.stack[at].resolved_path {
            return Some(path.clone());
        }
        let path = {
            let (ancestors, frames) = self.stack.split_at(at);
            self.path_for(&frames[0], ancestors)
        };
        self.stack[at].resolved_path = path.clone();
        path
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

    fn attach_text(&mut self, frame: &Frame, text: &str) {
        match frame.name.as_str() {
            "SHORT-NAME" => {
                if let Some(parent) = self.stack.last_mut() {
                    if knows_short_name(&parent.name) {
                        parent.short_name = Some(text.to_string());
                    }
                }
            }
            "DEFINITION-REF" => {
                if let Some(parent) = self.stack.last_mut() {
                    if is_definition_owner(&parent.name) {
                        parent.definition_ref = Some(text.to_string());
                        if let Some(dest) = dest_attribute(frame) {
                            parent.definition_dest = Some(dest);
                        }
                    }
                }
            }
            "UUID" => {
                if let Some(parent) = self.stack.last_mut() {
                    if is_definition_owner(&parent.name) {
                        parent.uuid = Some(text.to_string());
                    }
                }
            }
            "VALUE-REF" | "TARGET-REF" => {
                if let Some(at) = self.nearest(&self.stack, is_reference_value) {
                    let parent = &mut self.stack[at];
                    parent.target_raw_path = Some(text.to_string());
                    parent.target_dest = frame
                        .attrs
                        .as_ref()
                        .and_then(|attrs| attribute(attrs, "DEST"));
                }
            }
            "CONTEXT-ELEMENT-REF" => {
                if let Some(at) = self.nearest(&self.stack, is_reference_value) {
                    self.stack[at].context_paths.push(text.to_string());
                }
            }
            "DESTINATION-REF" => {
                if let Some(at) = self.nearest(&self.stack, is_definition_frame) {
                    let parent = &mut self.stack[at];
                    set_definition_field(parent, &frame.name, text);
                    if let Some(dest) = dest_attribute(frame) {
                        parent
                            .definition
                            .get_or_insert_with(Default::default)
                            .destination_dest = Some(dest);
                    }
                }
            }
            "VALUE" => {
                if let Some(parent) = self.stack.last_mut() {
                    if is_parameter_values(&parent.name) {
                        parent.value = Some(text.to_string());
                    }
                }
            }
            "SW-SYSCOND" => {
                if let Some(at) = self.nearest(&self.stack, owns_syscond) {
                    let parent = &mut self.stack[at];
                    parent.syscond = Some(append_syscond(
                        parent.syscond.as_deref(),
                        &normalize_space(text),
                    ));
                }
            }
            "WITH-AUTO" => {
                if let Some(parent) = self.stack.last_mut() {
                    if is_definition_kind(&parent.name) {
                        parent
                            .definition
                            .get_or_insert_with(Default::default)
                            .with_auto = Some(parse_true(text));
                    }
                }
            }
            "L-2" => {
                if let Some(at) = self.nearest(&self.stack, is_description_owner) {
                    set_definition_field(&mut self.stack[at], &frame.name, text);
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
                        set_definition_field(parent, &frame.name, text);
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
        if let Some(short_name) = frame.short_name.clone().filter(|name| !name.is_empty()) {
            self.stack[at].literals.push(short_name);
        }
    }
}

fn new_frame(name: Name, attrs: &[(String, String)], offset: usize) -> Frame {
    let mut hash = hash_text(FNV_OFFSET, "<");
    hash = hash_text(hash, &name);
    if !attrs.is_empty() {
        let mut ordered: Vec<&(String, String)> = attrs
            .iter()
            .filter(|(key, _)| key.as_str() != "UUID")
            .collect();
        ordered.sort_by(|left, right| left.0.cmp(&right.0));
        for (index, (key, value)) in ordered.iter().enumerate() {
            if index > 0 {
                hash = hash_text(hash, "\u{1}");
            }
            hash = hash_text(hash, key);
            hash = hash_text(hash, "=");
            hash = hash_text(hash, value);
        }
    }
    let uuid = if can_own_uuid(&name) {
        attribute(attrs, "UUID")
    } else {
        None
    };
    let kept_attrs = if keeps_attributes(&name) {
        Some(attrs.to_vec())
    } else {
        None
    };
    Frame {
        name,
        start: offset,
        text: String::new(),
        hash,
        attrs: kept_attrs,
        short_name: None,
        definition_ref: None,
        definition_dest: None,
        uuid,
        syscond: None,
        definition: None,
        literals: Vec::new(),
        target_raw_path: None,
        target_dest: None,
        context_paths: Vec::new(),
        value: None,
        resolved_path: None,
    }
}

/// The text tags whose own attributes matter: `DEST` is read from them later.
fn keeps_attributes(name: &str) -> bool {
    matches!(
        name,
        "DEFINITION-REF" | "VALUE-REF" | "TARGET-REF" | "DESTINATION-REF"
    )
}

/// The `DEST` attribute of a text tag, when it carries a non-empty one.
fn dest_attribute(frame: &Frame) -> Option<String> {
    frame
        .attrs
        .as_ref()
        .and_then(|attrs| attribute(attrs, "DEST"))
        .filter(|dest| !dest.is_empty())
}

fn attribute(attrs: &[(String, String)], name: &str) -> Option<String> {
    attrs
        .iter()
        .find(|(key, _)| key == name)
        .map(|(_, value)| value.clone())
}

fn with_element_path(element: &mut IndexElement, frame: &Frame, path: Option<String>) {
    if let Some(path) = path.filter(|path| !path.is_empty()) {
        element.path = Some(path);
    }
    if frame.short_name.is_some() {
        element.short_name = frame.short_name.clone();
    }
    if frame.definition_ref.is_some() {
        element.definition_ref = frame.definition_ref.clone();
    }
}

fn with_element_metadata(element: &mut IndexElement, frame: &Frame) {
    if frame.definition_dest.is_some() {
        element.definition_dest = frame.definition_dest.clone();
    }
    if frame.uuid.is_some() {
        element.uuid = frame.uuid.clone();
    }
    if is_path_element(&element.kind) {
        element.content_hash = Some(frame.hash);
    }
    if frame.syscond.is_some() {
        element.syscond = frame.syscond.clone();
    }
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
    let definition = frame.definition.get_or_insert_with(Default::default);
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
