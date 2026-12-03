#![no_main]

use libfuzzer_sys::fuzz_target;

// The scanner is the only entry point into ECUC parsing. Feed it arbitrary
// bytes so the tokenizer's byte-level state machine, UTF-16 offset mapping and
// tag stack are all exercised. Invalid UTF-8 is replaced rather than skipped:
// the VS Code host hands the engine decoded text, and replacement characters
// are valid hostile input.
fuzz_target!(|data: &[u8]| {
    let text = String::from_utf8_lossy(data).into_owned();
    let _ = arxml_core::ecuc::scan_ecuc_values(text);
});
