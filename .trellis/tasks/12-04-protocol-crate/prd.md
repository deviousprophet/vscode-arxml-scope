# Extract the shared arxml-protocol crate

## Goal

Move the stdio framing, envelope shape, protocol version and capability handshake
out of `arxml-engine/src/main.rs` into a crate shared by every host adapter.

## Requirements

- Add `rust/arxml-protocol` with:
  - frame read/write (`[u32 LE payload][u16 LE header][JSON header][body]`)
  - the request/response envelope helpers and failure envelope
  - `PROTOCOL_VERSION` and a capability list
  - a version/capability handshake the engine answers before document ops
- `arxml-engine` and `arxml-cli` depend on the crate; neither keeps a private copy
  of the framing.
- Keep the current op names and payloads working; this is an extraction, not a
  protocol redesign.
- Define the compatibility rule: a client with a different major protocol version
  gets a clear failure, not a partially working session.
- Add round-trip, truncated-frame and version-mismatch tests.

## Acceptance Criteria

- [ ] `arxml-engine` and `arxml-cli` share `arxml-protocol`; no duplicate frame
  reader/writer remains.
- [ ] The engine answers the handshake with version and capabilities.
- [ ] Existing engine smoke and VS Code tests pass unchanged.
- [ ] A mismatched protocol version fails with a documented message.
- [ ] Protocol docs describe framing, envelope and compatibility.

## Constraints

- Do not introduce a generic RPC framework or a second serialization format.
- Keep `serde_json::Value` for op-specific headers unless a typed model is
  required for the handshake.
- No behavior change for the current VS Code host.
