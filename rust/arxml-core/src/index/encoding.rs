//! Byte-order-mark and XML-declaration detection, the Rust port of
//! `src/core/text/encoding.ts`, plus a whole-buffer decoder for the labels the
//! index accepts.
//!
//! A BOM wins over the declaration. Anything outside the supported set is
//! refused instead of decoded as mojibake, so the host can skip that file.

use serde::{Deserialize, Serialize};

/// The encoding a file declares, and the BOM bytes to skip.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedEncoding {
    /// A label the decoder understands.
    pub label: String,
    /// Bytes to skip before decoding (the BOM length).
    pub bom_bytes: usize,
}

/// Reads the first chunk's BOM and XML declaration.
pub fn detect_encoding(head: &[u8]) -> Option<DetectedEncoding> {
    match bom_detection(head) {
        BomDetection::Found(encoding) => Some(encoding),
        BomDetection::Refused => None,
        BomDetection::None => declared_encoding(head),
    }
}

/// Detects and decodes one complete file buffer.
///
/// The host streams the same decision through `TextDecoder`; this helper exists
/// so the engine can accept raw bytes without depending on the host.
pub fn decode(bytes: &[u8]) -> Option<String> {
    let detected = detect_encoding(bytes)?;
    decode_with(bytes, &detected)
}

/// Decodes a buffer after the caller already detected its encoding.
pub fn decode_with(bytes: &[u8], detected: &DetectedEncoding) -> Option<String> {
    let body = bytes.get(detected.bom_bytes..).unwrap_or(&[]);
    match detected.label.as_str() {
        "utf-8" => Some(decode_utf8(body)),
        "utf-16le" => Some(decode_utf16(body, true)),
        "utf-16be" => Some(decode_utf16(body, false)),
        // WHATWG maps the ISO-8859-1 and US-ASCII labels to the windows-1252
        // decoder, so 0x80..=0x9f keep their printable mapping.
        "iso-8859-1" | "windows-1252" => Some(decode_windows_1252(body)),
        _ => None,
    }
}

enum BomDetection {
    Found(DetectedEncoding),
    Refused,
    None,
}

/// True when `head` starts with exactly the given bytes.
fn bytes_at(head: &[u8], expected: &[u8]) -> bool {
    head.len() >= expected.len() && head.starts_with(expected)
}

fn bom_encoding(head: &[u8]) -> Option<DetectedEncoding> {
    if bytes_at(head, &[0xef, 0xbb, 0xbf]) {
        return Some(encoding("utf-8", 3));
    }
    if bytes_at(head, &[0xff, 0xfe]) {
        return Some(encoding("utf-16le", 2));
    }
    if bytes_at(head, &[0xfe, 0xff]) {
        return Some(encoding("utf-16be", 2));
    }
    None
}

/// Resolves the BOM probes in precedence order, refusing UTF-32LE explicitly.
fn bom_detection(head: &[u8]) -> BomDetection {
    if bytes_at(head, &[0xff, 0xfe, 0x00, 0x00]) {
        return BomDetection::Refused; // UTF-32LE is not supported
    }
    match bom_encoding(head) {
        Some(encoding) => BomDetection::Found(encoding),
        None => BomDetection::None,
    }
}

fn encoding(label: &str, bom_bytes: usize) -> DetectedEncoding {
    DetectedEncoding {
        label: label.to_string(),
        bom_bytes,
    }
}

/// The first 256 bytes as one character per byte, for the declaration scan.
fn ascii_sample(head: &[u8]) -> String {
    head.iter()
        .take(256)
        .map(|byte| char::from(*byte))
        .collect()
}

/// The declaration's `encoding` attribute, or the UTF-8 default.
fn declared_encoding(head: &[u8]) -> Option<DetectedEncoding> {
    let pattern = regex::Regex::new(r#"(?i)<\?xml[^>]*\bencoding\s*=\s*["']([^"']+)["']"#)
        .expect("encoding declaration regex is valid");
    let sample = ascii_sample(head);
    let Some(captures) = pattern.captures(&sample) else {
        return Some(encoding("utf-8", 0));
    };
    let label = supported(captures[1].trim().to_lowercase().as_str())?;
    Some(encoding(label, 0))
}

fn supported(label: &str) -> Option<&'static str> {
    match label {
        "utf-8" | "utf8" => Some("utf-8"),
        "utf-16le" | "utf-16" => Some("utf-16le"),
        "utf-16be" => Some("utf-16be"),
        "iso-8859-1" | "latin1" => Some("iso-8859-1"),
        "windows-1252" | "cp1252" | "us-ascii" => Some("windows-1252"),
        _ => None,
    }
}

/// Decodes UTF-8 the way `TextDecoder` does, replacing each maximal invalid
/// subsequence without swallowing the byte that starts the next one.
fn decode_utf8(bytes: &[u8]) -> String {
    let mut decoded = String::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        let byte = bytes[at];
        if byte < 0x80 {
            decoded.push(char::from(byte));
            at += 1;
            continue;
        }
        let (needed, mut code_point) = match byte {
            0xc2..=0xdf => (1, u32::from(byte & 0x1f)),
            0xe0..=0xef => (2, u32::from(byte & 0x0f)),
            0xf0..=0xf4 => (3, u32::from(byte & 0x07)),
            _ => {
                decoded.push(char::REPLACEMENT_CHARACTER);
                at += 1;
                continue;
            }
        };
        let mut lower = 0x80;
        let mut upper = 0xbf;
        if byte == 0xe0 {
            lower = 0xa0;
        } else if byte == 0xed {
            upper = 0x9f;
        } else if byte == 0xf0 {
            lower = 0x90;
        } else if byte == 0xf4 {
            upper = 0x8f;
        }
        let mut seen = 0;
        let mut next = at + 1;
        while seen < needed && next < bytes.len() {
            let continuation = bytes[next];
            if continuation < lower || continuation > upper {
                break;
            }
            code_point = (code_point << 6) | u32::from(continuation & 0x3f);
            seen += 1;
            next += 1;
            lower = 0x80;
            upper = 0xbf;
        }
        if seen == needed {
            decoded.push(char::from_u32(code_point).unwrap_or(char::REPLACEMENT_CHARACTER));
        } else {
            // Consumed continuation bytes are part of this error; an invalid
            // byte is reprocessed as the start of the next sequence.
            decoded.push(char::REPLACEMENT_CHARACTER);
        }
        at = next;
    }
    decoded
}

fn decode_utf16(bytes: &[u8], little_endian: bool) -> String {
    let units: Vec<u16> = bytes
        .as_chunks::<2>()
        .0
        .iter()
        .map(|pair| {
            if little_endian {
                u16::from_le_bytes([pair[0], pair[1]])
            } else {
                u16::from_be_bytes([pair[0], pair[1]])
            }
        })
        .collect();
    char::decode_utf16(units)
        .map(|unit| unit.unwrap_or(char::REPLACEMENT_CHARACTER))
        .collect()
}

fn decode_windows_1252(bytes: &[u8]) -> String {
    bytes
        .iter()
        .map(|byte| match byte {
            0x80 => '\u{20ac}',
            0x82 => '\u{201a}',
            0x83 => '\u{0192}',
            0x84 => '\u{201e}',
            0x85 => '\u{2026}',
            0x86 => '\u{2020}',
            0x87 => '\u{2021}',
            0x88 => '\u{02c6}',
            0x89 => '\u{2030}',
            0x8a => '\u{0160}',
            0x8b => '\u{2039}',
            0x8c => '\u{0152}',
            0x8e => '\u{017d}',
            0x91 => '\u{2018}',
            0x92 => '\u{2019}',
            0x93 => '\u{201c}',
            0x94 => '\u{201d}',
            0x95 => '\u{2022}',
            0x96 => '\u{2013}',
            0x97 => '\u{2014}',
            0x98 => '\u{02dc}',
            0x99 => '\u{2122}',
            0x9a => '\u{0161}',
            0x9b => '\u{203a}',
            0x9c => '\u{0153}',
            0x9e => '\u{017e}',
            0x9f => '\u{0178}',
            other => char::from(*other),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn encoding_of(bytes: &[u8]) -> Option<(String, usize)> {
        detect_encoding(bytes).map(|encoding| (encoding.label, encoding.bom_bytes))
    }

    #[test]
    fn detects_boms() {
        assert_eq!(
            encoding_of(&[0xef, 0xbb, 0xbf, 0x3c]),
            Some(("utf-8".to_string(), 3))
        );
        assert_eq!(
            encoding_of(&[0xff, 0xfe, 0x3c, 0x00]),
            Some(("utf-16le".to_string(), 2))
        );
        assert_eq!(
            encoding_of(&[0xfe, 0xff, 0x00, 0x3c]),
            Some(("utf-16be".to_string(), 2))
        );
    }

    #[test]
    fn defaults_to_utf8_without_a_declaration() {
        assert_eq!(encoding_of(b"<AUTOSAR>"), Some(("utf-8".to_string(), 0)));
    }

    #[test]
    fn honours_supported_declarations_and_aliases() {
        let label = |declaration: &str| {
            detect_encoding(declaration.as_bytes()).map(|encoding| encoding.label)
        };
        assert_eq!(
            label(r#"<?xml version="1.0" encoding="ISO-8859-1"?><AUTOSAR>"#).as_deref(),
            Some("iso-8859-1")
        );
        assert_eq!(
            label(r#"<?xml version="1.0" encoding="windows-1252"?><AUTOSAR>"#).as_deref(),
            Some("windows-1252")
        );
        assert_eq!(
            label(r#"<?xml version='1.0' encoding=' UTF8 '?>"#).as_deref(),
            Some("utf-8")
        );
        assert_eq!(
            label(r#"<?xml version='1.0' encoding='utf-16'?>"#).as_deref(),
            Some("utf-16le")
        );
        assert_eq!(
            label(r#"<?xml version='1.0' encoding=' UTF-16BE '?>"#).as_deref(),
            Some("utf-16be")
        );
        assert_eq!(
            label(r#"<?xml version='1.0' encoding=' LaTiN1 '?>"#).as_deref(),
            Some("iso-8859-1")
        );
        assert_eq!(
            label(r#"<?xml version='1.0' encoding='us-ascii'?>"#).as_deref(),
            Some("windows-1252")
        );
        assert_eq!(
            label(r#"<?xml version='1.0' encoding='CP1252'?>"#).as_deref(),
            Some("windows-1252")
        );
    }

    #[test]
    fn refuses_unsupported_and_utf32le() {
        assert_eq!(
            encoding_of(b"<?xml version=\"1.0\" encoding=\"UTF-32\"?><AUTOSAR>"),
            None
        );
        assert_eq!(encoding_of(&[0xff, 0xfe, 0x00, 0x00, 0x3c]), None);
        assert_eq!(encoding_of(&[0xff, 0xfe, 0x00, 0x00]), None);
    }

    #[test]
    fn truncated_boms_fall_back_to_the_declaration_scan() {
        assert_eq!(encoding_of(&[0xef, 0xbb]), Some(("utf-8".to_string(), 0)));
        assert_eq!(encoding_of(&[0xff]), Some(("utf-8".to_string(), 0)));
        assert_eq!(encoding_of(&[0xfe]), Some(("utf-8".to_string(), 0)));
        assert_eq!(encoding_of(&[]), Some(("utf-8".to_string(), 0)));
    }

    #[test]
    fn declaration_scan_stops_at_256_bytes() {
        let late = format!(
            "{}<?xml version=\"1.0\" encoding=\"latin1\"?>",
            "x".repeat(250)
        );
        assert_eq!(encoding_of(late.as_bytes()), Some(("utf-8".to_string(), 0)));
        let early = format!(
            "<?xml version=\"1.0\" encoding=\"latin1\"?>{}",
            "x".repeat(400)
        );
        assert_eq!(
            encoding_of(early.as_bytes()),
            Some(("iso-8859-1".to_string(), 0))
        );
    }

    #[test]
    fn decodes_each_supported_label() {
        assert_eq!(
            decode(&[0xef, 0xbb, 0xbf, b'h', b'i']).as_deref(),
            Some("hi")
        );
        assert_eq!(
            decode(&[0xff, 0xfe, b'h', 0x00, b'i', 0x00]).as_deref(),
            Some("hi")
        );
        assert_eq!(
            decode(&[0xfe, 0xff, 0x00, b'h', 0x00, b'i']).as_deref(),
            Some("hi")
        );
        assert_eq!(decode(&[0xe9]).as_deref(), Some("\u{fffd}"));
        assert_eq!(
            decode(b"<?xml encoding=\"latin1\"?>\xe9").as_deref(),
            Some("<?xml encoding=\"latin1\"?>\u{e9}")
        );
        assert_eq!(
            decode(b"<?xml encoding=\"windows-1252\"?>\x80").as_deref(),
            Some("<?xml encoding=\"windows-1252\"?>\u{20ac}")
        );
        assert_eq!(
            decode(b"<?xml encoding=\"latin1\"?>\x80").as_deref(),
            Some("<?xml encoding=\"latin1\"?>\u{20ac}")
        );
    }

    #[test]
    fn invalid_utf8_replaces_like_text_decoder() {
        assert_eq!(decode(&[0xe9]).as_deref(), Some("\u{fffd}"));
        assert_eq!(decode(&[0xe9, 0x80]).as_deref(), Some("\u{fffd}"));
        assert_eq!(decode(&[0xf0, 0x80]).as_deref(), Some("\u{fffd}\u{fffd}"));
        assert_eq!(decode(&[0xc0, 0xaf]).as_deref(), Some("\u{fffd}\u{fffd}"));
        assert_eq!(
            decode(&[0xed, 0xa0, 0x80]).as_deref(),
            Some("\u{fffd}\u{fffd}\u{fffd}")
        );
    }
}
