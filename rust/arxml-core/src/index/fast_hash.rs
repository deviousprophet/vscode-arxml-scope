//! Hash plumbing for the index hot paths.
//!
//! The index maps are keyed by hashes this crate already computes (FNV over the
//! text, or a prepacked id). Re-hashing those with the default SipHash costs
//! more than the lookup on the 230k-element workspace fixture, so the maps use
//! an identity hasher that trusts the caller's integer key.

use std::collections::HashMap;
use std::hash::{BuildHasherDefault, Hasher};

#[derive(Default)]
pub(crate) struct IdentityHasher(u64);

impl Hasher for IdentityHasher {
    fn finish(&self) -> u64 {
        self.0
    }

    fn write(&mut self, bytes: &[u8]) {
        let mut value = self.0;
        for byte in bytes {
            value = (value ^ u64::from(*byte)).wrapping_mul(0x0000_0100_0000_01b3);
        }
        self.0 = value;
    }

    fn write_u64(&mut self, value: u64) {
        self.0 = value;
    }
}

pub(crate) type FastMap<K, V> = HashMap<K, V, BuildHasherDefault<IdentityHasher>>;
