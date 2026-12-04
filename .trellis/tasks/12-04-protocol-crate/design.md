# Design: arxml-protocol crate

## Boundary

`arxml-protocol` owns bytes on the wire, not domain operations.

```text
arxml-core        domain logic
arxml-protocol    framing, envelope, version, capabilities
arxml-engine      stdio server + op routing
arxml-cli         non-VS Code consumer
```

The engine keeps its op table; the crate does not know what `doc.rows` means.

## API

```rust
pub const PROTOCOL_VERSION: u16;
pub const MAX_FRAME_BYTES: usize;

pub struct Frame { pub header: serde_json::Value, pub body: Vec<u8> }
pub fn read_frame<R: Read>(input: &mut R) -> io::Result<Option<Frame>>;
pub fn write_frame<W: Write>(out: &mut W, header: &Value, body: &[u8]) -> io::Result<()>;

pub fn success(id: u64, header: Value, body: &[u8]) -> ...;
pub fn failure(id: u64, code: &str, reason: &str) -> ...;
pub fn capabilities() -> Capabilities;
```

The handshake is an ordinary request: `{"op":"hello"}` answered with
`{"ok":true,"protocol":PROTOCOL_VERSION,"capabilities":[...]}`. The host sends it
first; a major mismatch fails the session before any document is opened.

## Versioning

- Bump `PROTOCOL_VERSION` on any incompatible envelope or op change.
- Additive ops/capabilities do not bump the version; they are advertised.
- The engine reports its version; the host checks it and shows a clear error.
- The current VS Code host reads the same constant through its own copy; a later
  child can generate it from the crate or keep the TS constant in sync.

## Compatibility

Keep the current frame format and op payloads. The crate is an extraction of the
existing code with tests, so the VS Code host needs no change.

## Tests

- Round-trip a header-only and header+body frame.
- Truncated length, header and body fail without panicking.
- Frame above the limit is rejected.
- Hello returns version and capabilities.
- A client with a different major version gets `protocol_mismatch`.
