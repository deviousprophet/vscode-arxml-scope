//! Chunk-fed XML tokenizer for ARXML files.
//!
//! A port of `src/core/index/xmlStream.ts`. The index builder must read files
//! that do not fit comfortably in memory, so the parser is event based and
//! keeps only the prefix between consumed constructs and the next text run.
//! Events carry absolute UTF-16 offsets, matching VS Code's `Position` and the
//! TypeScript oracle; the buffer itself stores UTF-16 code units so chunk
//! boundaries are unobservable even inside a surrogate pair.

use crate::ecuc::text::{markup_declaration_end, strip_xml_prefix};

const CDATA_OPEN: &[u16] = &[
    b'<' as u16,
    b'!' as u16,
    b'[' as u16,
    b'C' as u16,
    b'D' as u16,
    b'A' as u16,
    b'T' as u16,
    b'A' as u16,
    b'[' as u16,
];
const CDATA_CLOSE: &[u16] = &[b']' as u16, b']' as u16, b'>' as u16];
const COMMENT_OPEN: &[u16] = &[b'<' as u16, b'!' as u16, b'-' as u16, b'-' as u16];
const COMMENT_CLOSE: &[u16] = &[b'-' as u16, b'-' as u16, b'>' as u16];

/// One stream event. The builder drains these after each chunk.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum XmlEvent {
    /// An opening tag. `offset` is the `<`.
    Open {
        name: String,
        attrs: Vec<(String, String)>,
        offset: usize,
    },
    /// A closing tag. `offset` is just past the `>` of `</…>`.
    Close { name: String, offset: usize },
    /// Character data between tags. Offsets bound the raw text.
    Text {
        text: String,
        start: usize,
        end: usize,
    },
}

struct TagScan {
    name: String,
    cursor: usize,
    closing: bool,
}

struct AttributeScan {
    name: String,
    value: String,
    next: usize,
    assign: bool,
}

pub struct XmlStreamParser {
    buffer: Vec<u16>,
    /// Absolute UTF-16 offset of `buffer[0]`.
    consumed: usize,
    text_buffer: Vec<u16>,
    text_start: isize,
    text_end: isize,
    events: Vec<XmlEvent>,
}

impl XmlStreamParser {
    pub fn new() -> Self {
        Self {
            buffer: Vec::new(),
            consumed: 0,
            text_buffer: Vec::new(),
            text_start: -1,
            text_end: -1,
            events: Vec::new(),
        }
    }

    /// Feeds one decoded text chunk.
    pub fn write(&mut self, chunk: &str) {
        if chunk.is_empty() {
            return;
        }
        self.buffer.extend(chunk.encode_utf16());
        self.consume(false);
    }

    /// Ends the stream: any complete tail is consumed, an unterminated construct is dropped.
    pub fn end(&mut self) {
        self.consume(true);
        self.flush_text();
        self.buffer.clear();
    }

    /// Takes the events emitted so far, in document order.
    pub fn drain(&mut self) -> Vec<XmlEvent> {
        std::mem::take(&mut self.events)
    }

    fn consume(&mut self, final_chunk: bool) {
        let at = self.consume_range(final_chunk);
        if at > 0 {
            self.consumed += at;
            self.buffer.drain(..at);
        }
    }

    /// Consumes every complete construct; returns the buffer prefix length to drop.
    fn consume_range(&mut self, final_chunk: bool) -> usize {
        let mut at = 0;
        while at < self.buffer.len() {
            let step = self.consume_step(at, final_chunk);
            if step.1 < 0 {
                return self.stopped_at(step.0, final_chunk);
            }
            at = step.1 as usize;
        }
        at
    }

    /// The prefix to drop when a construct is incomplete: all of it at end-of-stream.
    fn stopped_at(&self, at: usize, final_chunk: bool) -> usize {
        if final_chunk {
            self.buffer.len()
        } else {
            at
        }
    }

    /// Consumes the text and one construct at `at`; `end` is -1 when incomplete.
    fn consume_step(&mut self, at: usize, final_chunk: bool) -> (usize, isize) {
        let lt = index_of(&self.buffer, b'<' as u16, at);
        let Some(lt) = lt else {
            self.emit_text(at, self.buffer.len());
            return (self.buffer.len(), self.buffer.len() as isize);
        };
        if lt > at {
            self.emit_text(at, lt);
        }
        // A construct always ends a text run: flush before parsing it, so a text run
        // split by the chunk boundary is still emitted as one event.
        self.flush_text();
        (lt, self.read_construct(lt, final_chunk))
    }

    fn emit_text(&mut self, from: usize, to: usize) {
        if to <= from {
            return;
        }
        if self.breaks_text_run(from) {
            self.flush_text();
        }
        self.append_text(from, to);
    }

    /// True when the run so far ended before this range, so it must be flushed first.
    fn breaks_text_run(&self, from: usize) -> bool {
        self.text_start >= 0 && self.consumed + from != self.text_end as usize
    }

    fn append_text(&mut self, from: usize, to: usize) {
        if self.text_start < 0 {
            self.text_start = (self.consumed + from) as isize;
        }
        self.text_buffer.extend_from_slice(&self.buffer[from..to]);
        self.text_end = (self.consumed + to) as isize;
    }

    fn flush_text(&mut self) {
        if self.text_start < 0 || self.text_buffer.is_empty() {
            self.text_start = -1;
            self.text_end = -1;
            self.text_buffer.clear();
            return;
        }
        let text = String::from_utf16_lossy(&self.text_buffer);
        let start = self.text_start as usize;
        let end = self.text_end as usize;
        self.text_start = -1;
        self.text_end = -1;
        self.text_buffer.clear();
        self.events.push(XmlEvent::Text { text, start, end });
    }

    /// Consumes one construct at `at`; returns the index past it, or -1 when incomplete.
    fn read_construct(&mut self, at: usize, final_chunk: bool) -> isize {
        match self.skip_markup(at, final_chunk) {
            Some(end) => end,
            None => self.read_tag(at),
        }
    }

    /// Skips a comment, CDATA, PI or declaration at `at`; `None` when a tag starts there.
    fn skip_markup(&mut self, at: usize, final_chunk: bool) -> Option<isize> {
        if starts_with(&self.buffer, at, COMMENT_OPEN) {
            return Some(self.advance_past(at + COMMENT_OPEN.len(), COMMENT_CLOSE, final_chunk));
        }
        if starts_with(&self.buffer, at, CDATA_OPEN) {
            return self.read_cdata(at, final_chunk);
        }
        if starts_with(&self.buffer, at, &[b'<' as u16, b'?' as u16]) {
            return Some(self.advance_past(at + 2, &[b'?' as u16, b'>' as u16], final_chunk));
        }
        self.skip_declaration_tag(at, final_chunk)
    }

    fn read_cdata(&mut self, at: usize, final_chunk: bool) -> Option<isize> {
        if !starts_with(&self.buffer, at, CDATA_OPEN) {
            return None;
        }
        let content_start = at + CDATA_OPEN.len();
        match index_of_slice(&self.buffer, CDATA_CLOSE, content_start) {
            Some(close) => {
                self.emit_text(content_start, close);
                Some((close + CDATA_CLOSE.len()) as isize)
            }
            None => Some(self.incomplete_end(final_chunk)),
        }
    }

    fn skip_declaration_tag(&mut self, at: usize, final_chunk: bool) -> Option<isize> {
        if !starts_with(&self.buffer, at, &[b'<' as u16, b'!' as u16]) {
            return None;
        }
        Some(self.skip_declaration(at, final_chunk))
    }

    /// The cursor past `close_token`, or the incomplete marker at end-of-stream.
    fn advance_past(&mut self, from: usize, close_token: &[u16], final_chunk: bool) -> isize {
        match index_of_slice(&self.buffer, close_token, from) {
            Some(close) => (close + close_token.len()) as isize,
            None => self.incomplete_end(final_chunk),
        }
    }

    fn incomplete_end(&self, final_chunk: bool) -> isize {
        if final_chunk {
            self.buffer.len() as isize
        } else {
            -1
        }
    }

    /// Reads one start/end/self-closing tag.
    fn read_tag(&mut self, at: usize) -> isize {
        let gt = self.tag_end(at);
        if gt < 0 {
            return -1;
        }
        let gt = gt as usize;
        let raw = self.buffer[at..=gt].to_vec();
        self.emit_tag(&raw, at, gt);
        (gt + 1) as isize
    }

    fn emit_tag(&mut self, raw: &[u16], at: usize, gt: usize) {
        let tag = scan_tag(raw);
        if tag.name.is_empty() {
            return;
        }
        if tag.closing {
            self.events.push(XmlEvent::Close {
                name: tag.name,
                offset: self.consumed + gt + 1,
            });
            return;
        }
        let attrs = read_attributes(raw, tag.cursor);
        self.events.push(XmlEvent::Open {
            name: tag.name.clone(),
            attrs,
            offset: self.consumed + at,
        });
        if ends_with(raw, &[b'/' as u16, b'>' as u16]) {
            self.events.push(XmlEvent::Close {
                name: tag.name,
                offset: self.consumed + gt + 1,
            });
        }
    }

    /// The offset of the `>` that ends the tag at `at`, quote-aware.
    fn tag_end(&self, at: usize) -> isize {
        let mut quote: Option<u16> = None;
        for j in at + 1..self.buffer.len() {
            let character = self.buffer[j];
            quote = next_quote(quote, character);
            if is_tag_close(quote, character) {
                return j as isize;
            }
        }
        -1
    }

    /// Skips `<!DOCTYPE …>` including an internal subset in brackets.
    fn skip_declaration(&self, at: usize, final_chunk: bool) -> isize {
        let source = String::from_utf16_lossy(&self.buffer[at..]);
        let end = markup_declaration_end(&source, 0);
        if end != usize::MAX && end > 0 {
            let prefix = utf16_len(&source[..end]);
            return (at + prefix) as isize;
        }
        if final_chunk {
            self.buffer.len() as isize
        } else {
            -1
        }
    }
}

impl Default for XmlStreamParser {
    fn default() -> Self {
        Self::new()
    }
}

fn next_quote(quote: Option<u16>, character: u16) -> Option<u16> {
    if let Some(open) = quote {
        return if character == open { None } else { Some(open) };
    }
    if is_quote(character) {
        Some(character)
    } else {
        None
    }
}

fn is_quote(character: u16) -> bool {
    character == b'"' as u16 || character == b'\'' as u16
}

fn is_tag_close(quote: Option<u16>, character: u16) -> bool {
    quote.is_none() && character == b'>' as u16
}

fn scan_tag(raw: &[u16]) -> TagScan {
    let closing = raw.get(1) == Some(&(b'/' as u16));
    let start = if closing { 2 } else { 1 };
    let cursor = scan_tag_name(raw, start);
    let name = String::from_utf16_lossy(&raw[start..cursor]);
    TagScan {
        name: strip_xml_prefix(&name).to_string(),
        cursor,
        closing,
    }
}

fn scan_tag_name(raw: &[u16], from: usize) -> usize {
    let mut cursor = from;
    while cursor < raw.len() && !is_tag_name_terminator(raw[cursor]) {
        cursor += 1;
    }
    cursor
}

fn is_tag_name_terminator(character: u16) -> bool {
    character == b'>' as u16 || character == b'/' as u16 || is_xml_whitespace(character)
}

fn read_attributes(raw: &[u16], from: usize) -> Vec<(String, String)> {
    let mut attrs = Vec::new();
    let mut at = from;
    while at < raw.len() {
        at = skip_whitespace(raw, at);
        if is_attribute_list_end(raw.get(at).copied()) {
            break;
        }
        let attribute = scan_attribute(raw, at);
        if attribute.assign {
            attrs.push((attribute.name, attribute.value));
        }
        at = attribute.next;
    }
    attrs
}

fn scan_attribute(raw: &[u16], from: usize) -> AttributeScan {
    let name_end = scan_attribute_name(raw, from);
    let name = String::from_utf16_lossy(&raw[from..name_end]);
    let name = strip_xml_prefix(&name).to_string();
    let after_name = skip_whitespace(raw, name_end);
    if raw.get(after_name) != Some(&(b'=' as u16)) {
        return AttributeScan {
            assign: !name.is_empty(),
            name,
            value: String::new(),
            next: after_name,
        };
    }
    let value = scan_attribute_value(raw, skip_whitespace(raw, after_name + 1));
    AttributeScan {
        name,
        value: value.0,
        next: value.1,
        assign: true,
    }
}

fn scan_attribute_name(raw: &[u16], from: usize) -> usize {
    let mut at = from;
    while at < raw.len() && !is_attribute_name_end(raw[at]) {
        at += 1;
    }
    at
}

fn is_attribute_name_end(character: u16) -> bool {
    character == b'=' as u16
        || character == b'>' as u16
        || character == b'/' as u16
        || is_xml_whitespace(character)
}

fn scan_attribute_value(raw: &[u16], from: usize) -> (String, usize) {
    if from >= raw.len() {
        return (String::new(), from);
    }
    let quote = raw[from];
    if is_quote(quote) {
        let close = scan_until(raw, from + 1, quote);
        return (
            String::from_utf16_lossy(&raw[from + 1..close]),
            after_close(raw, close),
        );
    }
    let end = scan_unquoted(raw, from);
    (String::from_utf16_lossy(&raw[from..end]), end)
}

fn scan_until(raw: &[u16], from: usize, character: u16) -> usize {
    let mut at = from;
    while at < raw.len() && raw[at] != character {
        at += 1;
    }
    at
}

fn after_close(raw: &[u16], close: usize) -> usize {
    if close < raw.len() {
        close + 1
    } else {
        close
    }
}

fn scan_unquoted(raw: &[u16], from: usize) -> usize {
    let mut at = from;
    while at < raw.len() && !is_unquoted_value_end(raw[at]) {
        at += 1;
    }
    at
}

fn is_unquoted_value_end(character: u16) -> bool {
    character == b'>' as u16 || is_xml_whitespace(character)
}

fn is_attribute_list_end(character: Option<u16>) -> bool {
    character.is_none() || character == Some(b'>' as u16) || character == Some(b'/' as u16)
}

fn is_xml_whitespace(character: u16) -> bool {
    matches!(character, 0x20 | 0x09 | 0x0a | 0x0d)
}

fn skip_whitespace(buffer: &[u16], from: usize) -> usize {
    let mut at = from;
    while at < buffer.len() && is_xml_whitespace(buffer[at]) {
        at += 1;
    }
    at
}

fn starts_with(buffer: &[u16], at: usize, token: &[u16]) -> bool {
    at + token.len() <= buffer.len() && &buffer[at..at + token.len()] == token
}

fn ends_with(buffer: &[u16], token: &[u16]) -> bool {
    buffer.len() >= token.len() && &buffer[buffer.len() - token.len()..] == token
}

fn index_of(buffer: &[u16], character: u16, from: usize) -> Option<usize> {
    buffer[from..]
        .iter()
        .position(|candidate| *candidate == character)
        .map(|offset| from + offset)
}

fn index_of_slice(buffer: &[u16], token: &[u16], from: usize) -> Option<usize> {
    if token.is_empty() || from > buffer.len() {
        return None;
    }
    let end = buffer.len().saturating_sub(token.len());
    (from..=end).find(|at| &buffer[*at..*at + token.len()] == token)
}

fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}
