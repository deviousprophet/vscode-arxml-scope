# A2 large-document host capacity and limit

## Goal

Measure extension-host memory for large ECUC and diff documents and set a practical, documented limit.

## Requirements

- Measure host memory for representative large ECUC and diff documents.
- Set a cap below 512 MiB from the measurements.
- Refuse above the cap with a clear message or open read-only, per the decision.
- Document the policy and the recovery path.
- Add a boundary test and a large-file manual run.

## Acceptance Criteria

- [ ] Measurements are recorded.
- [ ] The cap is below 512 MiB and documented.
- [ ] The boundary path is tested.
- [ ] No OOM or extension-host crash in the large-file run.

## Dependencies / Notes

- Parent: v0.15.0 release.
- Open decision: refuse versus read-only above the cap.

## Out Of Scope

- Changing the document format or row payload size.
- Row windows and the first row store.
