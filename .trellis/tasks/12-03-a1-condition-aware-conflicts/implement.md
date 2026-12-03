# Implementation — A1 condition-aware conflicts

1. Trace `IndexElement` construction and add the effective condition without a second scan.
2. Update the copy comparison key and `isVariantAlternative`.
3. Add the fixture matrix and the warnings/silence assertions.
4. Run the validation suite, then a real multi-ECU/variant workspace.
5. Update the validation spec and the severity documentation.
6. Rollback: keep the old comparison behind a single helper if the condition data is unavailable.
