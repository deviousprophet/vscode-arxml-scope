# B4 index benchmarks and native memory status

## Goal

Measure the Rust index and report native memory in engine status.

## Requirements

- Benchmark index build, query and update on large workspaces.
- Report native memory in engine status.
- Record the numbers against the release targets.

## Acceptance Criteria

- [ ] Benchmarks are reproducible.
- [ ] Native memory is visible in status.
- [ ] The release targets have measured numbers.

## Dependencies / Notes

- Parent: v0.15.0 release.

## Out Of Scope

- Changing the row payload or first-load budget.
