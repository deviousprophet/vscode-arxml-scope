# Implementation — A2 large-document capacity

1. Add the measurement harness and record baseline numbers.
2. Choose the cap from the data (<512 MiB host memory).
3. Enforce it in the editor and diff open paths with a clear message.
4. Add boundary tests and update the user docs.
5. Run the large-file manual check and the full gates.
6. Rollback: remove the guard; no data or protocol change.
