//! Rebuild generation guard, the Rust port of
//! `src/core/index/rebuildGuard.ts`.
//!
//! A file read can start before a full rebuild and finish after the rebuild's
//! snapshot is applied. The read's content is older than the snapshot, so it
//! must not overwrite it. Every read carries a generation token; a rebuild
//! invalidates every token issued before it started.

/// Issues read generations and invalidates them on a rebuild.
#[derive(Clone, Debug, Default)]
pub struct RebuildGuard {
    generation: u64,
}

impl RebuildGuard {
    pub fn new() -> Self {
        Self { generation: 0 }
    }

    /// Starts a rebuild and invalidates every read that began before it.
    pub fn begin_rebuild(&mut self) -> u64 {
        self.generation += 1;
        self.generation
    }

    /// Captures the generation a read is about to use.
    pub fn begin_read(&self) -> u64 {
        self.generation
    }

    /// True when a rebuild started after the read began.
    pub fn is_stale(&self, read: u64) -> bool {
        read != self.generation
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_rebuild_invalidates_earlier_reads() {
        let mut guard = RebuildGuard::new();
        let read = guard.begin_read();
        assert!(!guard.is_stale(read));
        assert_eq!(guard.begin_rebuild(), 1);
        assert!(guard.is_stale(read));
        assert!(!guard.is_stale(guard.begin_read()));
    }
}
