//! Reader for the checked-in index-parity differences.
//!
//! The TypeScript oracle and the Rust golden tests share
//! `src/test/parity/intentional-differences.json`. A difference between the
//! engine and the oracle passes only when its stable id is recorded there; the
//! reason field is reviewed by the parity gate.

use std::collections::BTreeSet;
use std::sync::OnceLock;

const MANIFEST: &str = include_str!("../../../../src/test/parity/intentional-differences.json");

fn recorded() -> &'static BTreeSet<String> {
    static IDS: OnceLock<BTreeSet<String>> = OnceLock::new();
    IDS.get_or_init(|| {
        let manifest: serde_json::Value =
            serde_json::from_str(MANIFEST).expect("intentional-differences.json parses");
        manifest
            .get("differences")
            .and_then(|differences| differences.as_array())
            .expect("intentional-differences.json has a differences array")
            .iter()
            .map(|entry| {
                entry
                    .get("id")
                    .and_then(|id| id.as_str())
                    .filter(|id| !id.is_empty())
                    .expect("every recorded difference has a non-empty id")
                    .to_string()
            })
            .collect()
    })
}

/// True when `id` is recorded as an accepted engine/oracle difference.
pub fn is_recorded(id: &str) -> bool {
    recorded().contains(id)
}
