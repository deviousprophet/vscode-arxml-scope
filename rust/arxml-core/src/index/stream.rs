//! Chunk-fed XML tokenizer for ARXML files.
//!
//! A port of `src/core/index/xmlStream.ts`. The index builder must read files
//! that do not fit comfortably in memory, so the parser is event based and
//! consumes one decoded text chunk at a time.
//!
//! The scanner works on UTF-8 bytes, so tag, attribute and text spans are
//! borrowed slices of the input. Offsets in events are UTF-16 code units (the
//! unit every index range uses); the mapping is advanced monotonically while
//! scanning, so non-ASCII text costs one extra pass over its own bytes.

use std::borrow::Cow;
use std::rc::Rc;

use super::fast_hash::FastMap;

use crate::ecuc::text::{is_xml_whitespace, markup_declaration_end, strip_xml_prefix};

const CDATA_OPEN: &[u8] = b"<![CDATA[";
const CDATA_CLOSE: &[u8] = b"]]>";
const COMMENT_OPEN: &[u8] = b"<!--";
const COMMENT_CLOSE: &[u8] = b"-->";

/// An interned XML tag name. Cloning shares the text; comparisons with string
/// literals stay allocation-free.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Name(Rc<str>);

impl Name {
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl std::ops::Deref for Name {
    type Target = str;

    fn deref(&self) -> &str {
        &self.0
    }
}

impl From<&str> for Name {
    fn from(value: &str) -> Self {
        Name(Rc::from(value))
    }
}

impl PartialEq<&str> for Name {
    fn eq(&self, other: &&str) -> bool {
        self.as_str() == *other
    }
}

impl PartialEq<str> for Name {
    fn eq(&self, other: &str) -> bool {
        self.as_str() == other
    }
}

impl std::fmt::Display for Name {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.as_str())
    }
}

/// One raw attribute (`name` has its namespace prefix stripped, `value` is the
/// undecoded text between the quotes).
#[derive(Clone, Copy)]
pub struct Attribute<'a> {
    pub name: &'a str,
    pub value: &'a str,
}

const EMPTY_ATTRIBUTE: Attribute<'static> = Attribute {
    name: "",
    value: "",
};

/// Attributes of one tag. Tags in practice carry a handful, so the common case
/// fills a fixed array; a vector is only allocated beyond that.
pub struct Attributes<'a> {
    items: [Attribute<'a>; 4],
    len: usize,
    overflow: Vec<Attribute<'a>>,
}

impl<'a> Attributes<'a> {
    fn new() -> Self {
        Self {
            items: [EMPTY_ATTRIBUTE; 4],
            len: 0,
            overflow: Vec::new(),
        }
    }

    fn push(&mut self, attribute: Attribute<'a>) {
        if self.len < self.items.len() {
            self.items[self.len] = attribute;
            self.len += 1;
            return;
        }
        if self.overflow.is_empty() {
            self.overflow.extend_from_slice(&self.items);
        }
        self.overflow.push(attribute);
    }

    fn as_slice(&self) -> &[Attribute<'a>] {
        if self.overflow.is_empty() {
            &self.items[..self.len]
        } else {
            &self.overflow
        }
    }
}

/// One stream event. Spans borrow the chunk buffer, so the sink must consume the
/// event before the parser is used again.
pub enum XmlEvent<'a> {
    /// An opening tag. `offset` is the `<`.
    Open {
        name: Name,
        attrs: &'a [Attribute<'a>],
        offset: usize,
    },
    /// A closing tag. `offset` is just past the `>` of `</…>`.
    Close { name: Name, offset: usize },
    /// Character data between tags. `text` is borrowed when the run was one
    /// contiguous slice, owned when it spanned several.
    Text {
        text: Cow<'a, str>,
        start: usize,
        end: usize,
    },
}

/// Streaming XML tokenizer.
pub struct XmlStreamParser {
    buffer: Vec<u8>,
    /// UTF-16 offset of `buffer[0]`.
    base_u16: usize,
    /// Cached mapping cursor: buffer index and its absolute UTF-16 offset.
    map_byte: usize,
    map_u16: usize,
    names: FastMap<u64, Vec<Name>>,
    text_start: Option<usize>,
    text_end: usize,
    text_slice: Option<(usize, usize)>,
    text_owned: String,
    text_parts: usize,
    /// All input so far is ASCII, so byte and UTF-16 offsets coincide.
    ascii: bool,
}

impl XmlStreamParser {
    pub fn new() -> Self {
        Self {
            buffer: Vec::new(),
            base_u16: 0,
            map_byte: 0,
            map_u16: 0,
            names: FastMap::default(),
            text_start: None,
            text_end: 0,
            text_slice: None,
            text_owned: String::new(),
            text_parts: 0,
            ascii: true,
        }
    }

    /// UTF-16 offset of buffer index `at`. Calls must move forward.
    fn offset(&mut self, at: usize) -> usize {
        if self.ascii {
            self.map_byte = at;
            return self.base_u16 + at;
        }
        if at < self.map_byte {
            self.map_byte = 0;
            self.map_u16 = self.base_u16;
        }
        for &byte in &self.buffer[self.map_byte..at] {
            if byte & 0xC0 != 0x80 {
                self.map_u16 += if byte >= 0xF0 { 2 } else { 1 };
            }
        }
        self.map_byte = at;
        self.map_u16
    }

    fn drain(&mut self, at: usize) {
        if at == 0 {
            return;
        }
        if self.ascii {
            self.base_u16 += at;
        } else {
            self.offset(at);
            self.base_u16 = self.map_u16;
        }
        self.buffer.drain(..at);
        self.map_byte = 0;
    }

    /// Feeds one decoded text chunk.
    pub fn write(&mut self, chunk: &str, sink: &mut impl FnMut(XmlEvent<'_>)) {
        if chunk.is_empty() {
            return;
        }
        if !chunk.is_ascii() {
            self.ascii = false;
        }
        self.buffer.extend_from_slice(chunk.as_bytes());
        self.consume(false, sink);
    }

    /// Ends the stream: consumes the complete tail, drops an unterminated construct.
    pub fn end(&mut self, sink: &mut impl FnMut(XmlEvent<'_>)) {
        self.consume(true, sink);
        self.flush_text(sink);
    }

    fn consume(&mut self, final_chunk: bool, sink: &mut impl FnMut(XmlEvent<'_>)) {
        let at = self.consume_range(final_chunk, sink);
        self.drain(at);
    }

    fn consume_range(&mut self, final_chunk: bool, sink: &mut impl FnMut(XmlEvent<'_>)) -> usize {
        let mut at = 0;
        while at < self.buffer.len() {
            let Some(lt) = find_byte(&self.buffer, b'<', at) else {
                if final_chunk {
                    self.append_text(at, self.buffer.len(), sink);
                    self.flush_text(sink);
                    return self.buffer.len();
                }
                return at;
            };
            if lt > at {
                self.append_text(at, lt, sink);
            }
            self.flush_text(sink);
            match self.read_construct(lt, final_chunk, sink) {
                Some(end) => at = end,
                None => return lt,
            }
        }
        at
    }

    fn append_text(&mut self, from: usize, to: usize, sink: &mut impl FnMut(XmlEvent<'_>)) {
        if to <= from {
            return;
        }
        let start = self.offset(from);
        let end = self.offset(to);
        if self.text_start.is_none() {
            if self.buffer[from..to]
                .iter()
                .all(|byte| is_xml_whitespace(*byte))
            {
                return;
            }
            self.text_start = Some(start);
            self.text_end = end;
            self.text_slice = Some((from, to));
            self.text_parts = 1;
            return;
        }
        if self.text_end != start {
            self.flush_text(sink);
            self.append_text(from, to, sink);
            return;
        }
        if self.text_parts == 1 {
            if let Some((first, last)) = self.text_slice.take() {
                self.text_owned.push_str(
                    std::str::from_utf8(&self.buffer[first..last]).expect("chunk bytes are UTF-8"),
                );
            }
        }
        self.text_owned
            .push_str(std::str::from_utf8(&self.buffer[from..to]).expect("chunk bytes are UTF-8"));
        self.text_parts += 1;
        self.text_end = end;
    }

    fn flush_text(&mut self, sink: &mut impl FnMut(XmlEvent<'_>)) {
        let Some(start) = self.text_start.take() else {
            return;
        };
        let end = self.text_end;
        let owned = std::mem::take(&mut self.text_owned);
        let text = match self.text_slice.take() {
            Some((from, to)) if self.text_parts == 1 => Cow::Borrowed(
                std::str::from_utf8(&self.buffer[from..to]).expect("chunk bytes are UTF-8"),
            ),
            _ => Cow::Owned(owned),
        };
        self.text_parts = 0;
        sink(XmlEvent::Text { text, start, end });
    }

    /// Consumes one construct at `at`; returns the byte index past it, or `None`
    /// when it is incomplete and more input may arrive.
    fn read_construct(
        &mut self,
        at: usize,
        final_chunk: bool,
        sink: &mut impl FnMut(XmlEvent<'_>),
    ) -> Option<usize> {
        if starts_with(&self.buffer, at, COMMENT_OPEN) {
            return self.skip_until(at, COMMENT_OPEN.len(), COMMENT_CLOSE, final_chunk);
        }
        if starts_with(&self.buffer, at, CDATA_OPEN) {
            let content = at + CDATA_OPEN.len();
            let close = find_slice(&self.buffer, CDATA_CLOSE, content)?;
            self.append_text(content, close, sink);
            self.flush_text(sink);
            return Some(close + CDATA_CLOSE.len());
        }
        if starts_with(&self.buffer, at, b"<!") || starts_with(&self.buffer, at, b"<?") {
            let source = std::str::from_utf8(&self.buffer[at..]).expect("chunk bytes are UTF-8");
            let end = markup_declaration_end(source, 0);
            if end == usize::MAX {
                return if final_chunk {
                    Some(self.buffer.len())
                } else {
                    None
                };
            }
            return Some(at + end);
        }
        self.read_tag(at, final_chunk, sink)
    }

    fn skip_until(&self, at: usize, from: usize, close: &[u8], final_chunk: bool) -> Option<usize> {
        match find_slice(&self.buffer, close, at + from) {
            Some(end) => Some(end + close.len()),
            None if final_chunk => Some(self.buffer.len()),
            None => None,
        }
    }

    fn read_tag(
        &mut self,
        at: usize,
        final_chunk: bool,
        sink: &mut impl FnMut(XmlEvent<'_>),
    ) -> Option<usize> {
        let gt = match find_tag_close(&self.buffer, at) {
            Some(gt) => gt,
            None if final_chunk => return Some(self.buffer.len()),
            None => return None,
        };
        self.emit_tag(at, gt, sink);
        Some(gt + 1)
    }

    fn emit_tag(&mut self, at: usize, gt: usize, sink: &mut impl FnMut(XmlEvent<'_>)) {
        let closing = self.buffer.get(at + 1) == Some(&b'/');
        let name_start = if closing { at + 2 } else { at + 1 };
        let name_end = name_start
            + self.buffer[name_start..gt]
                .iter()
                .position(|byte| is_tag_name_end(*byte))
                .unwrap_or(gt - name_start);
        if name_end == name_start {
            return;
        }
        let name = {
            let raw_name =
                std::str::from_utf8(&self.buffer[name_start..name_end]).expect("UTF-8 chunk");
            intern_name(&mut self.names, strip_xml_prefix(raw_name))
        };
        let offset = self.offset(at);
        let close_offset = self.offset(gt + 1);
        if closing {
            sink(XmlEvent::Close {
                name,
                offset: close_offset,
            });
            return;
        }
        let attrs = read_attributes(&self.buffer[at..gt + 1], name_end - at);
        let self_closing = gt > at && self.buffer[gt - 1] == b'/';
        if self_closing {
            sink(XmlEvent::Open {
                name: name.clone(),
                attrs: attrs.as_slice(),
                offset,
            });
            sink(XmlEvent::Close {
                name,
                offset: close_offset,
            });
        } else {
            sink(XmlEvent::Open {
                name,
                attrs: attrs.as_slice(),
                offset,
            });
        }
    }
}

fn intern_name(names: &mut FastMap<u64, Vec<Name>>, raw: &str) -> Name {
    let mut hash = 0xcbf2_9ce4_8422_2325u64;
    for byte in raw.bytes() {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    if let Some(bucket) = names.get(&hash) {
        for name in bucket {
            if name.as_str() == raw {
                return name.clone();
            }
        }
    }
    let name = Name::from(raw);
    names.entry(hash).or_default().push(name.clone());
    name
}

impl Default for XmlStreamParser {
    fn default() -> Self {
        Self::new()
    }
}

fn read_attributes(raw: &[u8], mut cursor: usize) -> Attributes<'_> {
    let mut attrs = Attributes::new();
    loop {
        cursor = skip_whitespace(raw, cursor);
        match raw.get(cursor) {
            None | Some(b'>') | Some(b'/') => return attrs,
            _ => {}
        }
        let name_end = scan_attribute_name(raw, cursor);
        let after_name = skip_whitespace(raw, name_end);
        if raw.get(after_name) != Some(&b'=') {
            attrs.push(Attribute {
                name: strip_xml_prefix(
                    std::str::from_utf8(&raw[cursor..name_end]).expect("chunk bytes are UTF-8"),
                ),
                value: "",
            });
            cursor = after_name;
            continue;
        }
        let value_start = skip_whitespace(raw, after_name + 1);
        let (value, next) = scan_attribute_value(raw, value_start);
        attrs.push(Attribute {
            name: strip_xml_prefix(
                std::str::from_utf8(&raw[cursor..name_end]).expect("chunk bytes are UTF-8"),
            ),
            value,
        });
        cursor = next;
    }
}

fn scan_attribute_name(raw: &[u8], from: usize) -> usize {
    let mut cursor = from;
    while cursor < raw.len() {
        let byte = raw[cursor];
        if is_xml_whitespace(byte) || byte == b'=' || byte == b'/' || byte == b'>' {
            break;
        }
        cursor += 1;
    }
    cursor
}

fn scan_attribute_value(raw: &[u8], from: usize) -> (&str, usize) {
    match raw.get(from) {
        Some(quote @ (b'"' | b'\'')) => {
            let close = find_byte(raw, *quote, from + 1).unwrap_or(raw.len());
            let value = std::str::from_utf8(&raw[from + 1..close]).expect("chunk bytes are UTF-8");
            (value, (close + 1).min(raw.len()))
        }
        _ => {
            let mut cursor = from;
            while cursor < raw.len() && !is_unquoted_value_end(raw[cursor]) {
                cursor += 1;
            }
            (
                std::str::from_utf8(&raw[from..cursor]).expect("chunk bytes are UTF-8"),
                cursor,
            )
        }
    }
}

fn is_unquoted_value_end(byte: u8) -> bool {
    is_xml_whitespace(byte) || byte == b'>' || byte == b'/'
}

fn is_tag_name_end(byte: u8) -> bool {
    byte == b'>' || byte == b'/' || is_xml_whitespace(byte)
}

fn skip_whitespace(raw: &[u8], mut from: usize) -> usize {
    while from < raw.len() && is_xml_whitespace(raw[from]) {
        from += 1;
    }
    from
}

/// Finds the `>` that closes a tag, ignoring quoted `>` characters.
fn find_tag_close(raw: &[u8], at: usize) -> Option<usize> {
    let mut quote: Option<u8> = None;
    let mut cursor = at + 1;
    while cursor < raw.len() {
        let byte = raw[cursor];
        if let Some(open) = quote {
            if byte == open {
                quote = None;
            }
        } else if byte == b'"' || byte == b'\'' {
            quote = Some(byte);
        } else if byte == b'>' {
            return Some(cursor);
        }
        cursor += 1;
    }
    None
}

fn starts_with(buffer: &[u8], at: usize, token: &[u8]) -> bool {
    buffer.len() >= at + token.len() && &buffer[at..at + token.len()] == token
}

fn find_byte(buffer: &[u8], byte: u8, from: usize) -> Option<usize> {
    buffer[from.min(buffer.len())..]
        .iter()
        .position(|candidate| *candidate == byte)
        .map(|index| index + from)
}

fn find_slice(buffer: &[u8], token: &[u8], from: usize) -> Option<usize> {
    if token.is_empty() || buffer.len() < from + token.len() {
        return None;
    }
    buffer[from..]
        .windows(token.len())
        .position(|window| window == token)
        .map(|index| index + from)
}
