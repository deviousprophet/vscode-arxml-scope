//! Resident memory of the engine process, for `Show Engine Status`.
//!
//! The host can only read `/proc` on Linux, so the engine reports its own
//! resident set on every platform we ship.

/// The process's resident set in bytes, or `None` when the platform has no
/// cheap way to read it.
#[cfg(target_os = "linux")]
pub fn resident_bytes() -> Option<usize> {
    let status = std::fs::read_to_string("/proc/self/status").ok()?;
    let line = status.lines().find(|line| line.starts_with("VmRSS:"))?;
    let kib = line.split_whitespace().nth(1)?.parse::<usize>().ok()?;
    Some(kib.saturating_mul(1024))
}

/// The process's resident set in bytes, or `None` when the platform has no
/// cheap way to read it.
#[cfg(windows)]
pub fn resident_bytes() -> Option<usize> {
    use std::ffi::c_void;
    use std::mem::{size_of, zeroed};

    #[repr(C)]
    struct ProcessMemoryCounters {
        cb: u32,
        page_fault_count: u32,
        peak_working_set_size: usize,
        working_set_size: usize,
        quota_peak_paged_pool_usage: usize,
        quota_paged_pool_usage: usize,
        quota_peak_non_paged_pool_usage: usize,
        quota_non_paged_pool_usage: usize,
        pagefile_usage: usize,
        peak_pagefile_usage: usize,
    }

    extern "system" {
        fn GetCurrentProcess() -> *mut c_void;
    }

    #[link(name = "psapi")]
    extern "system" {
        fn GetProcessMemoryInfo(
            process: *mut c_void,
            counters: *mut ProcessMemoryCounters,
            cb: u32,
        ) -> i32;
    }

    let mut counters: ProcessMemoryCounters = unsafe { zeroed() };
    counters.cb = size_of::<ProcessMemoryCounters>() as u32;
    let ok = unsafe { GetProcessMemoryInfo(GetCurrentProcess(), &mut counters, counters.cb) };
    (ok != 0).then_some(counters.working_set_size)
}

/// The process's resident set in bytes, or `None` when the platform has no
/// cheap way to read it.
#[cfg(target_os = "macos")]
pub fn resident_bytes() -> Option<usize> {
    let mut info: libc::proc_taskinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of::<libc::proc_taskinfo>() as libc::c_int;
    let written = unsafe {
        libc::proc_pidinfo(
            std::process::id() as libc::c_int,
            libc::PROC_PIDTASKINFO,
            0,
            &mut info as *mut libc::proc_taskinfo as *mut libc::c_void,
            size,
        )
    };
    (written == size).then_some(info.pti_resident_size as usize)
}

#[cfg(not(any(target_os = "linux", windows, target_os = "macos")))]
pub fn resident_bytes() -> Option<usize> {
    None
}

#[cfg(test)]
mod tests {
    #[test]
    fn reports_a_positive_resident_set() {
        if cfg!(any(target_os = "linux", windows, target_os = "macos")) {
            assert!(super::resident_bytes().is_some_and(|bytes| bytes > 0));
        }
    }
}
