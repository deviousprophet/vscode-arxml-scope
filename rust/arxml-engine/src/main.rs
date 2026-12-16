//! The ARXML/ECUC engine process.
//!
//! Framed protocol over stdio: `[u32 LE payload_len][u16 LE header_len][header JSON]
//! [body bytes]`. The body carries document text and row JSON raw, so nothing is
//! escaped twice. The engine never writes a file; it answers plans, rows and row
//! patches, and the VS Code host applies them.
//!
//! One request is answered by one or more frames sharing its `id`; streaming
//! operations mark the last frame with `"chunk":{"last":true}`. A malformed frame
//! is a protocol error: the process exits 1 and the client restarts it.

mod memory;

use std::collections::HashMap;
use std::io::{self, Read, Write};
use std::panic::{catch_unwind, AssertUnwindSafe};

use arxml_core::copy::{plan_copy, plan_delete, CopySpec};
use arxml_core::diff::patch::{patch_between, AppliedEdit, PatchOutcome, PatchSide};
use arxml_core::diff::{
    build_diff_document, DiffDocument, DiffHeader, DiffOptions, DiffSide, FileLabel,
};
use arxml_core::ecuc::{edit, project_index, Document, Row, RowOptions};
use arxml_core::index::{
    resolve_definition, DefinitionUser, ElementRefusal, ElementResolution, FileIndex, IndexElement,
    IndexReference, WorkspaceIndex,
};
use arxml_core::search::{plan_replace, search_diff, ReplaceRequest, SearchOptions};
use serde_json::{json, Value};

const MAX_FRAME: usize = 64 * 1024 * 1024;
const ROWS_PER_CHUNK: usize = 4000;
/// Payload budget for a chunked JSON answer; the body plus header must stay
/// below the host's `MAX_FRAME` no matter how many files or rows it carries.
/// The 4 KiB reserve covers the frame prefix and header JSON.
const FRAME_BUDGET: usize = 32 * 1024 * 1024 - 4096;
const MAX_DOCUMENT: usize = 512 * 1024 * 1024;
const _: () = assert!(FRAME_BUDGET < MAX_FRAME);

struct Frame {
    header: Value,
    body: Vec<u8>,
}

/// A chunked document upload; the body is assembled before it is decoded as UTF-8.
enum UploadKind {
    Open { options: RowOptions, uri: String },
    Resync { doc_id: u32 },
    Load { uri: String },
}

struct Upload {
    kind: UploadKind,
    bytes: Vec<u8>,
    next_seq: u32,
}

fn read_frame(input: &mut impl Read) -> io::Result<Option<Frame>> {
    let mut len_bytes = [0u8; 4];
    match input.read_exact(&mut len_bytes) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(error) => return Err(error),
    }
    let len = u32::from_le_bytes(len_bytes) as usize;
    if !(2..=MAX_FRAME).contains(&len) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("bad frame length {len}"),
        ));
    }
    let mut payload = vec![0u8; len];
    input.read_exact(&mut payload)?;
    let header_len = u16::from_le_bytes([payload[0], payload[1]]) as usize;
    if header_len + 2 > payload.len() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "header length exceeds frame",
        ));
    }
    let header = serde_json::from_slice(&payload[2..2 + header_len])
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
    Ok(Some(Frame {
        header,
        body: payload[2 + header_len..].to_vec(),
    }))
}

fn write_frame(out: &mut impl Write, header: &Value, body: &[u8]) -> io::Result<()> {
    let header = serde_json::to_vec(header)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
    if header.len() > u16::MAX as usize {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "header too large",
        ));
    }
    let payload_len = 2 + header.len() + body.len();
    out.write_all(&(payload_len as u32).to_le_bytes())?;
    out.write_all(&(header.len() as u16).to_le_bytes())?;
    out.write_all(&header)?;
    out.write_all(body)?;
    out.flush()
}

/// Writes one successful JSON answer; the value becomes the frame body.
fn write_json<T: serde::Serialize>(out: &mut impl Write, id: u64, value: &T) -> Result<(), String> {
    let body = serde_json::to_vec(value).map_err(|error| error.to_string())?;
    write_frame(out, &json!({"id": id, "ok": true}), &body).map_err(|error| error.to_string())
}

/// Writes a JSON value split over frames whose body never exceeds `budget`.
/// The host joins the bodies before parsing. An empty value is still one frame.
fn write_json_chunked_with_budget<T: serde::Serialize>(
    out: &mut impl Write,
    id: u64,
    value: &T,
    budget: usize,
) -> Result<(), String> {
    let bytes = serde_json::to_vec(value).map_err(|error| error.to_string())?;
    let budget = budget.max(1);
    if bytes.is_empty() {
        return write_frame(
            out,
            &json!({"id": id, "ok": true, "chunk": {"seq": 0, "last": true, "total": 1}}),
            b"",
        )
        .map_err(|error| error.to_string());
    }
    let total = bytes.len().div_ceil(budget);
    for (seq, chunk) in bytes.chunks(budget).enumerate() {
        write_frame(
            out,
            &json!({"id": id, "ok": true, "chunk": {"seq": seq, "last": seq + 1 == total, "total": total}}),
            chunk,
        )
        .map_err(|error| error.to_string())?;
    }
    Ok(())
}

/// Byte-bounded chunking for index projections (snapshot, load, file).
fn write_json_chunked<T: serde::Serialize>(
    out: &mut impl Write,
    id: u64,
    value: &T,
) -> Result<(), String> {
    write_json_chunked_with_budget(out, id, value, FRAME_BUDGET)
}

/// The document `diff.patch` measures against, plus the text lengths it saw.
struct DiffBaseline {
    left_id: u32,
    right_id: u32,
    left_header: Value,
    right_header: Value,
    left_len: usize,
    right_len: usize,
    options: DiffOptions,
    document: DiffDocument,
}

struct Engine {
    documents: HashMap<u32, Document>,
    document_files: HashMap<u32, String>,
    uploads: HashMap<u32, Upload>,
    next_document: u32,
    next_upload: u32,
    last_diff: Option<DiffBaseline>,
    workspace: WorkspaceIndex,
    texts: arxml_core::text::TextCache,
}

impl Engine {
    fn new() -> Self {
        Self {
            documents: HashMap::new(),
            document_files: HashMap::new(),
            uploads: HashMap::new(),
            next_document: 1,
            next_upload: 1,
            last_diff: None,
            workspace: WorkspaceIndex::new(),
            texts: arxml_core::text::TextCache::default(),
        }
    }

    /// Reserves one upload id; the caller inserts the upload with it.
    fn next_upload_id(&mut self) -> u32 {
        let upload_id = self.next_upload;
        self.next_upload += 1;
        upload_id
    }
}

fn main() {
    let mut engine = Engine::new();
    let stdin = io::stdin();
    let mut input = stdin.lock();
    let stdout = io::stdout();
    let mut out = stdout.lock();

    loop {
        let frame = match read_frame(&mut input) {
            Ok(Some(frame)) => frame,
            Ok(None) => break,
            Err(error) => {
                let _ = write_frame(
                    &mut out,
                    &json!({"ok": false, "fatal": "protocol", "reason": error.to_string()}),
                    &[],
                );
                std::process::exit(1);
            }
        };
        let id = frame.header.get("id").and_then(Value::as_u64).unwrap_or(0);
        let op = frame
            .header
            .get("op")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if op == "shutdown" {
            let _ = write_frame(&mut out, &json!({"id": id, "ok": true}), &[]);
            break;
        }
        let result = catch_unwind(AssertUnwindSafe(|| {
            engine.dispatch(id, &op, &frame.header, &frame.body)
        }));
        match result {
            Ok(Ok(())) => {}
            Ok(Err(error)) => {
                let _ = write_frame(&mut out, &failure_frame(id, error), &[]);
            }
            Err(_) => {
                let _ = write_frame(
                    &mut out,
                    &json!({"id": id, "ok": false, "code": "panic", "reason": "engine error during this operation"}),
                    &[],
                );
            }
        }
        // The cold plain search answered with the existing matcher above; warm
        // its haystack after the response is flushed so the next query reuses it.
        let _ = catch_unwind(AssertUnwindSafe(|| {
            for document in engine.documents.values_mut() {
                document.warm_search_haystack();
            }
        }));
    }
}

/// A follow refusal in the same words the host uses; never leaks the enum.
fn follow_refusal_message(
    raw_path: &str,
    reason: ElementRefusal,
    actual_kind: Option<String>,
) -> String {
    match reason {
        ElementRefusal::Absent => format!("No workspace target for \"{raw_path}\"."),
        ElementRefusal::Ambiguous => {
            format!("Target \"{raw_path}\" is ambiguous; no file was opened.")
        }
        ElementRefusal::DestMismatch => format!(
            "Target \"{raw_path}\" is a {}, not the type the reference expects.",
            actual_kind.unwrap_or_else(|| "different kind".to_string())
        ),
    }
}

/// The error envelope, with a machine code for the failures a client can act on.
fn failure_frame(id: u64, error: String) -> Value {
    if let Some(reason) = error.strip_prefix("invalid_regex: ") {
        return json!({"id": id, "ok": false, "code": "invalid_regex", "reason": reason});
    }
    if let Some(reason) = error.strip_prefix("no_baseline: ") {
        return json!({"id": id, "ok": false, "code": "no_baseline", "reason": reason});
    }
    let code = error.starts_with("document exceeds").then_some("too_large");
    match code {
        Some(code) => json!({"id": id, "ok": false, "code": code, "reason": error}),
        None => json!({"id": id, "ok": false, "reason": error}),
    }
}

impl Engine {
    fn dispatch(&mut self, id: u64, op: &str, header: &Value, body: &[u8]) -> Result<(), String> {
        let mut out = io::stdout().lock();
        match op {
            "hello" => write_frame(
                &mut out,
                &json!({
                    "id": id,
                    "ok": true,
                    "protocol": arxml_core::ENGINE_PROTOCOL,
                    "engine": arxml_core::engine_version(),
                }),
                &[],
            )
            .map_err(|error| error.to_string()),
            "status" => write_frame(
                &mut out,
                &json!({
                    "id": id,
                    "ok": true,
                    "memoryBytes": memory::resident_bytes(),
                }),
                &[],
            )
            .map_err(|error| error.to_string()),
            "doc.open" => self.open_document(id, &mut out, header, body),
            "doc.open.begin" => self.open_begin(id, &mut out, header),
            "doc.open.chunk" => self.upload_chunk(id, &mut out, header, body),
            "doc.open.end" => self.open_end(id, &mut out, header),
            "index.load.begin" => self.load_begin(id, &mut out, header),
            "index.load.chunk" => self.upload_chunk(id, &mut out, header, body),
            "index.load.end" => self.load_end(id, &mut out, header),
            "doc.resync.begin" => self.resync_begin(id, &mut out, header),
            "doc.resync.chunk" => self.upload_chunk(id, &mut out, header, body),
            "doc.resync.end" => self.resync_end(id, &mut out, header),
            "upload.abort" => self.upload_abort(id, &mut out, header),
            "doc.close" => {
                let document = header.get("docId").and_then(Value::as_u64).unwrap_or(0) as u32;
                self.documents.remove(&document);
                self.document_files.remove(&document);
                write_frame(&mut out, &json!({"id": id, "ok": true}), &[])
                    .map_err(|error| error.to_string())
            }
            "doc.rows" => self.rows(id, &mut out, header),
            "doc.index" => self.index(id, &mut out, header),
            "index.file" => self.index_file(id, &mut out, header, body),
            "index.load" => self.workspace_load(id, &mut out, header, body),
            "index.loadMany" => self.workspace_load_many(id, &mut out, header, body),
            "index.snapshot" => self.workspace_snapshot(id, &mut out),
            "index.replaceAll" => self.workspace_replace_all(id, &mut out, body),
            "index.upsert" => self.workspace_upsert(id, &mut out, body),
            "index.remove" => self.workspace_remove(id, &mut out, header),
            "index.stats" => self.workspace_stats(id, &mut out),
            "index.fileList" => self.workspace_file_list(id, &mut out),
            "index.element" => self.workspace_element(id, &mut out, header),
            "index.resolveTarget" => self.workspace_resolve_target(id, &mut out, header),
            "index.resolveReference" => self.workspace_resolve_reference(id, &mut out, header),
            "index.referencesFor" => self.workspace_references_for(id, &mut out, header),
            "index.definition" => self.workspace_definition(id, &mut out, header),
            "index.definitionEntry" => self.workspace_definition_entry(id, &mut out, header),
            "index.definitionCandidateCount" => {
                self.workspace_definition_candidate_count(id, &mut out, header)
            }
            "index.definitionUsers" => self.workspace_definition_users(id, &mut out, header),
            "index.packageSources" => self.workspace_package_sources(id, &mut out),
            "text.open" => self.text_open(id, &mut out, header, body),
            "text.close" => self.text_close(id, &mut out, header),
            "text.symbols" => self.text_symbols(id, &mut out, header),
            "text.token" => self.text_token(id, &mut out, header),
            "text.links" => self.text_links(id, &mut out, header),
            "text.hover" => self.text_hover(id, &mut out, header),
            "doc.plan" => self.plan(id, &mut out, header),
            "doc.update" => self.update(id, &mut out, header),
            "doc.resync" => self.resync(id, &mut out, header, body),
            "doc.node" => self.node(id, &mut out, header),
            "doc.model" => self.model(id, &mut out, header),
            "diff.compute" => self.diff_compute(id, &mut out, header),
            "diff.patch" => self.diff_patch(id, &mut out, header),
            "diff.search" => self.diff_search(id, &mut out, header),
            "copy.plan" => self.copy_plan(id, &mut out, header),
            "doc.search" => self.doc_search(id, &mut out, header),
            "doc.replace" => self.doc_replace(id, &mut out, header),
            other => Err(format!("unknown operation {other}")),
        }
    }

    fn open_document(
        &mut self,
        id: u64,
        out: &mut impl Write,
        header: &Value,
        body: &[u8],
    ) -> Result<(), String> {
        let text = String::from_utf8(body.to_vec()).map_err(|_| "document body is not UTF-8")?;
        let options = row_options(header)?;
        let uri = header
            .get("uri")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        self.store_document(id, out, text, options, Some(uri))
    }

    /// Creates the document and answers the same envelope for both open paths.
    fn store_document(
        &mut self,
        id: u64,
        out: &mut impl Write,
        text: String,
        options: RowOptions,
        uri: Option<String>,
    ) -> Result<(), String> {
        let document_id = self.next_document;
        self.next_document += 1;
        if let Some(uri) = uri {
            self.document_files.insert(document_id, uri);
        }
        let document = Document::with_options(text, options);
        let (modules, containers, parameters) = document.counts();
        let response = json!({
            "id": id,
            "ok": true,
            "docId": document_id,
            "ecuc": document.is_ecuc(),
            "modules": modules,
            "containers": containers,
            "parameters": parameters,
            "textLength": document.text_len(),
        });
        self.documents.insert(document_id, document);
        write_frame(out, &response, &[]).map_err(|error| error.to_string())
    }

    /// Reserves an id and stores an empty upload for it.
    fn start_upload(&mut self, kind: UploadKind) -> u32 {
        let upload_id = self.next_upload_id();
        self.uploads.insert(
            upload_id,
            Upload {
                kind,
                bytes: Vec::new(),
                next_seq: 0,
            },
        );
        upload_id
    }

    /// Opens a chunked workspace index load; mirrors the document upload path.
    fn load_begin(&mut self, id: u64, out: &mut impl Write, header: &Value) -> Result<(), String> {
        let uri = header
            .get("uri")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let upload_id = self.start_upload(UploadKind::Load { uri });
        write_frame(
            out,
            &json!({"id": id, "ok": true, "uploadId": upload_id}),
            &[],
        )
        .map_err(|error| error.to_string())
    }

    /// Upserts the assembled workspace load text and answers its `FileIndex`.
    fn load_end(&mut self, id: u64, out: &mut impl Write, header: &Value) -> Result<(), String> {
        let upload_id = upload_id(header)?;
        let Some(upload) = self.uploads.remove(&upload_id) else {
            return Err("unknown upload".to_string());
        };
        let UploadKind::Load { uri } = upload.kind else {
            return Err("upload is not a workspace load".to_string());
        };
        let text = String::from_utf8(upload.bytes).map_err(|_| "index body is not UTF-8")?;
        self.workspace.upsert_text(&uri, &text);
        let index = self
            .workspace
            .file(&uri)
            .ok_or("workspace load did not produce a file")?;
        write_json_chunked(out, id, &index)
    }

    fn open_begin(&mut self, id: u64, out: &mut impl Write, header: &Value) -> Result<(), String> {
        let uri = header
            .get("uri")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let upload_id = self.start_upload(UploadKind::Open {
            options: row_options(header)?,
            uri,
        });
        write_frame(
            out,
            &json!({"id": id, "ok": true, "uploadId": upload_id}),
            &[],
        )
        .map_err(|error| error.to_string())
    }

    fn resync_begin(
        &mut self,
        id: u64,
        out: &mut impl Write,
        header: &Value,
    ) -> Result<(), String> {
        let document_id = doc_id(header)?;
        if !self.documents.contains_key(&document_id) {
            return Err("unknown document".to_string());
        }
        let upload_id = self.start_upload(UploadKind::Resync {
            doc_id: document_id,
        });
        write_frame(
            out,
            &json!({"id": id, "ok": true, "uploadId": upload_id}),
            &[],
        )
        .map_err(|error| error.to_string())
    }

    fn upload_chunk(
        &mut self,
        id: u64,
        out: &mut impl Write,
        header: &Value,
        body: &[u8],
    ) -> Result<(), String> {
        let upload_id = upload_id(header)?;
        let seq = header.get("seq").and_then(Value::as_u64).unwrap_or(0) as u32;
        let Some((expected, length)) = self
            .uploads
            .get(&upload_id)
            .map(|upload| (upload.next_seq, upload.bytes.len()))
        else {
            return Err("unknown upload".to_string());
        };
        if seq != expected {
            self.uploads.remove(&upload_id);
            return Err(format!("chunk {seq} out of order; expected {expected}"));
        }
        if length + body.len() > MAX_DOCUMENT {
            self.uploads.remove(&upload_id);
            return Err(format!(
                "document exceeds the {} MiB cap",
                MAX_DOCUMENT / (1024 * 1024)
            ));
        }
        let Some(upload) = self.uploads.get_mut(&upload_id) else {
            return Err("unknown upload".to_string());
        };
        upload.bytes.extend_from_slice(body);
        upload.next_seq += 1;
        let received = upload.bytes.len();
        let next_seq = upload.next_seq;
        write_frame(
            out,
            &json!({"id": id, "ok": true, "received": received, "nextSeq": next_seq}),
            &[],
        )
        .map_err(|error| error.to_string())
    }

    fn open_end(&mut self, id: u64, out: &mut impl Write, header: &Value) -> Result<(), String> {
        let upload_id = upload_id(header)?;
        let Some(upload) = self.uploads.remove(&upload_id) else {
            return Err("unknown upload".to_string());
        };
        let UploadKind::Open { options, uri } = upload.kind else {
            return Err("upload is not a document open".to_string());
        };
        let text = String::from_utf8(upload.bytes).map_err(|_| "document body is not UTF-8")?;
        self.store_document(id, out, text, options, Some(uri))
    }

    fn resync_end(&mut self, id: u64, out: &mut impl Write, header: &Value) -> Result<(), String> {
        let upload_id = upload_id(header)?;
        let Some(upload) = self.uploads.remove(&upload_id) else {
            return Err("unknown upload".to_string());
        };
        let UploadKind::Resync { doc_id } = upload.kind else {
            return Err("upload is not a document resync".to_string());
        };
        let text = String::from_utf8(upload.bytes).map_err(|_| "document body is not UTF-8")?;
        let document = self.documents.get_mut(&doc_id).ok_or("unknown document")?;
        document.resync(text);
        write_frame(out, &json!({"id": id, "ok": true}), &[]).map_err(|error| error.to_string())
    }

    fn upload_abort(
        &mut self,
        id: u64,
        out: &mut impl Write,
        header: &Value,
    ) -> Result<(), String> {
        let upload_id = upload_id(header)?;
        self.uploads.remove(&upload_id);
        write_frame(out, &json!({"id": id, "ok": true}), &[]).map_err(|error| error.to_string())
    }

    fn rows(&mut self, id: u64, out: &mut impl Write, header: &Value) -> Result<(), String> {
        let document_id = doc_id(header)?;
        let options: RowOptions = header
            .get("options")
            .cloned()
            .map(serde_json::from_value)
            .transpose()
            .map_err(|error| error.to_string())?
            .unwrap_or_default();
        let file = self.document_files.get(&document_id).cloned();
        let mut rows = {
            let document = self
                .documents
                .get_mut(&document_id)
                .ok_or("unknown document")?;
            document.set_options(options);
            document.rows().to_vec()
        };
        self.annotate_rows(file.as_deref(), &mut rows);
        let total = rows.len();
        if total == 0 {
            return write_frame(
                out,
                &json!({"id": id, "ok": true, "chunk": {"seq": 0, "last": true, "total": 0}}),
                b"[]",
            )
            .map_err(|error| error.to_string());
        }
        let mut seq = 0usize;
        for chunk in rows.chunks(ROWS_PER_CHUNK) {
            let last = seq + chunk.len() >= total;
            let body = serde_json::to_vec(chunk).map_err(|error| error.to_string())?;
            write_frame(
                out,
                &json!({"id": id, "ok": true, "chunk": {"seq": seq, "last": last, "total": total}}),
                &body,
            )
            .map_err(|error| error.to_string())?;
            seq += chunk.len();
        }
        Ok(())
    }

    fn index(&mut self, id: u64, out: &mut impl Write, header: &Value) -> Result<(), String> {
        let document_id = doc_id(header)?;
        let file = header
            .get("file")
            .and_then(Value::as_str)
            .ok_or("file is required")?;
        let document = self.documents.get(&document_id).ok_or("unknown document")?;
        let projection = project_index(document.model(), file);
        write_json_chunked(out, id, &projection)
    }

    fn index_file(
        &mut self,
        id: u64,
        out: &mut impl Write,
        header: &Value,
        body: &[u8],
    ) -> Result<(), String> {
        let uri = header.get("uri").and_then(Value::as_str).unwrap_or("");
        let text = std::str::from_utf8(body).map_err(|_| "index body is not UTF-8")?;
        let index = arxml_core::index::build_file_index(uri, text);
        write_json_chunked(out, id, &index)
    }

    /// Parses one supplied document into the workspace and answers its projection.
    fn workspace_load(
        &mut self,
        id: u64,
        out: &mut impl Write,
        header: &Value,
        body: &[u8],
    ) -> Result<(), String> {
        let uri = header
            .get("uri")
            .and_then(Value::as_str)
            .ok_or("uri is required")?
            .to_string();
        let text = std::str::from_utf8(body).map_err(|_| "index body is not UTF-8")?;
        self.workspace.upsert_text(&uri, text);
        let file = self
            .workspace
            .file(&uri)
            .ok_or("workspace load did not produce a file")?;
        write_json_chunked(out, id, &file)
    }

    /// Bulk-loads supplied texts, optionally replacing the workspace first, and
    /// answers each batch's `FileIndex` projection.
    fn workspace_load_many(
        &mut self,
        id: u64,
        out: &mut impl Write,
        header: &Value,
        body: &[u8],
    ) -> Result<(), String> {
        #[derive(serde::Deserialize)]
        struct SuppliedFile {
            uri: String,
            text: String,
        }
        let files: Vec<SuppliedFile> = serde_json::from_slice(body)
            .map_err(|error| format!("workspace texts are not valid JSON: {error}"))?;
        let reset = header
            .get("reset")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if reset {
            self.workspace.clear();
        }
        let mut loaded = Vec::with_capacity(files.len());
        for file in files {
            self.workspace.upsert_text(&file.uri, &file.text);
            if let Some(index) = self.workspace.file(&file.uri) {
                loaded.push(index);
            }
        }
        write_json_chunked(out, id, &loaded)
    }

    /// The workspace as `FileIndex[]`; a read-only projection for validation.
    fn workspace_snapshot(&mut self, id: u64, out: &mut impl Write) -> Result<(), String> {
        let files: Vec<FileIndex> = self
            .workspace
            .file_list()
            .into_iter()
            .filter_map(|uri| self.workspace.file(uri))
            .collect();
        write_json_chunked(out, id, &files)
    }

    /// Fills the workspace-index fields the host used to add after row building.
    fn annotate_rows(&mut self, file: Option<&str>, rows: &mut [Row]) {
        for row in rows {
            if !row.definition_ref.is_empty() {
                if let Some(info) = resolve_definition(&mut self.workspace, &row.definition_ref) {
                    row.definition = Some(info);
                } else {
                    let count = self
                        .workspace
                        .definition_candidate_count(&row.definition_ref);
                    if count >= 2 {
                        row.definition_count = Some(count);
                    }
                }
            }
            if row.kind != "reference" || row.followable != Some(false) {
                continue;
            }
            let Some(target) = row.target.as_deref().filter(|target| !target.is_empty()) else {
                continue;
            };
            match self
                .workspace
                .resolve_target(target, row.target_dest.as_deref(), file)
            {
                ElementResolution::Found { .. } => {
                    row.followable = Some(true);
                }
                ElementResolution::Refused {
                    reason,
                    actual_kind,
                    ..
                } => {
                    row.follow_reason = Some(follow_refusal_message(target, reason, actual_kind));
                }
            }
        }
    }

    fn workspace_replace_all(
        &mut self,
        id: u64,
        out: &mut impl Write,
        body: &[u8],
    ) -> Result<(), String> {
        let files: Vec<FileIndex> = serde_json::from_slice(body)
            .map_err(|error| format!("workspace files are not valid FileIndex JSON: {error}"))?;
        self.workspace.replace_all(files);
        write_json(out, id, &self.workspace.stats())
    }

    fn workspace_upsert(
        &mut self,
        id: u64,
        out: &mut impl Write,
        body: &[u8],
    ) -> Result<(), String> {
        let file: FileIndex = serde_json::from_slice(body)
            .map_err(|error| format!("workspace file is not valid FileIndex JSON: {error}"))?;
        self.workspace.upsert(file);
        write_json(out, id, &self.workspace.stats())
    }

    fn workspace_remove(
        &mut self,
        id: u64,
        out: &mut impl Write,
        header: &Value,
    ) -> Result<(), String> {
        let uri = header
            .get("uri")
            .and_then(Value::as_str)
            .ok_or("uri is required")?;
        self.workspace.remove(uri);
        write_json(out, id, &self.workspace.stats())
    }

    fn workspace_stats(&mut self, id: u64, out: &mut impl Write) -> Result<(), String> {
        write_json(out, id, &self.workspace.stats())
    }

    fn workspace_file_list(&mut self, id: u64, out: &mut impl Write) -> Result<(), String> {
        let files: Vec<&str> = self.workspace.file_list().into_iter().collect();
        write_json(out, id, &files)
    }

    fn workspace_element(
        &mut self,
        id: u64,
        out: &mut impl Write,
        header: &Value,
    ) -> Result<(), String> {
        let path = header
            .get("path")
            .and_then(Value::as_str)
            .ok_or("path is required")?;
        let element = self.workspace.element(path);
        write_json(out, id, &element)
    }

    fn workspace_resolve_target(
        &mut self,
        id: u64,
        out: &mut impl Write,
        header: &Value,
    ) -> Result<(), String> {
        let path = header
            .get("path")
            .and_then(Value::as_str)
            .ok_or("path is required")?;
        let dest = header.get("dest").and_then(Value::as_str);
        let source_file = header.get("sourceFile").and_then(Value::as_str);
        let resolution = self.workspace.resolve_target(path, dest, source_file);
        write_json(out, id, &resolution)
    }

    fn workspace_resolve_reference(
        &mut self,
        id: u64,
        out: &mut impl Write,
        header: &Value,
    ) -> Result<(), String> {
        let value = header
            .get("reference")
            .cloned()
            .ok_or("reference is required")?;
        let reference: IndexReference = serde_json::from_value(value)
            .map_err(|error| format!("reference is not a valid IndexReference: {error}"))?;
        let resolution = self.workspace.resolve_reference(&reference);
        write_json(out, id, &resolution)
    }

    fn workspace_references_for(
        &mut self,
        id: u64,
        out: &mut impl Write,
        header: &Value,
    ) -> Result<(), String> {
        let value = header
            .get("element")
            .cloned()
            .ok_or("element is required")?;
        let element: IndexElement = serde_json::from_value(value)
            .map_err(|error| format!("element is not a valid IndexElement: {error}"))?;
        let references = self.workspace.references_for(&element);
        write_json(out, id, &references)
    }

    fn workspace_definition(
        &mut self,
        id: u64,
        out: &mut impl Write,
        header: &Value,
    ) -> Result<(), String> {
        let definition_ref = header
            .get("definitionRef")
            .and_then(Value::as_str)
            .ok_or("definitionRef is required")?;
        let info = resolve_definition(&mut self.workspace, definition_ref);
        write_json(out, id, &info)
    }

    fn workspace_definition_entry(
        &mut self,
        id: u64,
        out: &mut impl Write,
        header: &Value,
    ) -> Result<(), String> {
        let definition_ref = header
            .get("definitionRef")
            .and_then(Value::as_str)
            .ok_or("definitionRef is required")?;
        let entry = self.workspace.definition_entry(definition_ref);
        write_json(out, id, &entry)
    }

    fn workspace_definition_candidate_count(
        &mut self,
        id: u64,
        out: &mut impl Write,
        header: &Value,
    ) -> Result<(), String> {
        let definition_ref = header
            .get("definitionRef")
            .and_then(Value::as_str)
            .ok_or("definitionRef is required")?;
        let count = self.workspace.definition_candidate_count(definition_ref);
        write_json(out, id, &count)
    }

    fn workspace_definition_users(
        &mut self,
        id: u64,
        out: &mut impl Write,
        header: &Value,
    ) -> Result<(), String> {
        let definition_path = header
            .get("definitionPath")
            .and_then(Value::as_str)
            .ok_or("definitionPath is required")?;
        let users: Vec<DefinitionUser> = self.workspace.definition_users(definition_path);
        write_json(out, id, &users)
    }

    fn workspace_package_sources(&mut self, id: u64, out: &mut impl Write) -> Result<(), String> {
        let mut sources: Vec<Value> = Vec::new();
        for (path, files) in self.workspace.package_sources() {
            sources.push(json!({"path": path, "files": files}));
        }
        write_json(out, id, &sources)
    }

    fn text_open(
        &mut self,
        id: u64,
        out: &mut impl Write,
        header: &Value,
        body: &[u8],
    ) -> Result<(), String> {
        let uri = header
            .get("uri")
            .and_then(Value::as_str)
            .ok_or("uri is required")?
            .to_string();
        let version = header
            .get("version")
            .and_then(Value::as_i64)
            .ok_or("version is required")?;
        let text = std::str::from_utf8(body).map_err(|_| "text body is not UTF-8")?;
        let document = self.texts.open(&uri, version, text);
        write_json(
            out,
            id,
            &json!({"version": document.version, "ecuc": document.ecuc}),
        )
    }

    fn text_close(&mut self, id: u64, out: &mut impl Write, header: &Value) -> Result<(), String> {
        let uri = header
            .get("uri")
            .and_then(Value::as_str)
            .ok_or("uri is required")?;
        self.texts.close(uri);
        write_json(out, id, &true)
    }

    fn text_symbols(
        &mut self,
        id: u64,
        out: &mut impl Write,
        header: &Value,
    ) -> Result<(), String> {
        let (uri, version) = text_header(header)?;
        let document = text_document(&self.texts, uri, version)?;
        let symbols = document
            .model()
            .map(arxml_core::text::symbols::document_symbols);
        write_json(out, id, &symbols)
    }

    fn text_token(&mut self, id: u64, out: &mut impl Write, header: &Value) -> Result<(), String> {
        let (uri, version) = text_header(header)?;
        let offset = text_offset(header)?;
        let document = text_document(&self.texts, uri, version)?;
        let answer = document
            .model()
            .map(|model| arxml_core::text::tokens::token_at(model, document.node_index(), offset))
            .unwrap_or_default();
        write_json(out, id, &answer)
    }

    fn text_links(&mut self, id: u64, out: &mut impl Write, header: &Value) -> Result<(), String> {
        let (uri, version) = text_header(header)?;
        let document = text_document(&self.texts, uri, version)?;
        let links = arxml_core::text::links::link_spans(document, &mut self.workspace, uri);
        write_json(out, id, &links)
    }

    fn text_hover(&mut self, id: u64, out: &mut impl Write, header: &Value) -> Result<(), String> {
        let (uri, version) = text_header(header)?;
        let offset = text_offset(header)?;
        let document = text_document(&self.texts, uri, version)?;
        let hover = arxml_core::text::hover::hover_at(document, &mut self.workspace, uri, offset);
        write_json(out, id, &hover)
    }

    fn plan(&mut self, id: u64, out: &mut impl Write, header: &Value) -> Result<(), String> {
        let document_id = doc_id(header)?;
        let document = self.documents.get(&document_id).ok_or("unknown document")?;
        let node_id = header
            .get("nodeId")
            .and_then(Value::as_str)
            .ok_or("nodeId is required")?;
        let kind = header
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or("value");
        let value = header.get("value").and_then(Value::as_str).unwrap_or("");
        let plan = match kind {
            "value" => edit::plan_value_edit(
                document.model(),
                document.index(),
                document.text(),
                node_id,
                value,
            ),
            "field" => edit::plan_field_edit(
                document.model(),
                document.index(),
                document.text(),
                node_id,
                header
                    .get("field")
                    .and_then(Value::as_str)
                    .unwrap_or("shortName"),
                value,
            ),
            other => return Err(format!("unknown plan kind {other}")),
        };
        let body = serde_json::to_vec(&plan).map_err(|error| error.to_string())?;
        write_frame(out, &json!({"id": id, "ok": true}), &body).map_err(|error| error.to_string())
    }

    fn update(&mut self, id: u64, out: &mut impl Write, header: &Value) -> Result<(), String> {
        let document_id = doc_id(header)?;
        let edits = header
            .get("edits")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let document = self
            .documents
            .get_mut(&document_id)
            .ok_or("unknown document")?;
        let mut changes: Vec<(usize, usize, String)> = Vec::new();
        for edit in edits {
            let start = edit.get("start").and_then(Value::as_u64).unwrap_or(0) as usize;
            let end = edit.get("end").and_then(Value::as_u64).unwrap_or(0) as usize;
            let text = edit
                .get("text")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            changes.push((start, end, text));
        }
        changes.sort_by_key(|change| std::cmp::Reverse(change.0));
        let file = self.document_files.get(&document_id).cloned();
        let mut patch = document.apply_changes(&changes);
        let (modules, containers, parameters) = document.counts();
        self.annotate_rows(file.as_deref(), &mut patch.rows);
        let body = serde_json::to_vec(&patch).map_err(|error| error.to_string())?;
        let response = json!({
            "id": id,
            "ok": true,
            "header": {"modules": modules, "containers": containers, "parameters": parameters},
        });
        write_frame(out, &response, &body).map_err(|error| error.to_string())
    }

    fn resync(
        &mut self,
        id: u64,
        out: &mut impl Write,
        header: &Value,
        body: &[u8],
    ) -> Result<(), String> {
        let document_id = doc_id(header)?;
        let text = String::from_utf8(body.to_vec()).map_err(|_| "document body is not UTF-8")?;
        let document = self
            .documents
            .get_mut(&document_id)
            .ok_or("unknown document")?;
        document.resync(text);
        write_frame(out, &json!({"id": id, "ok": true}), &[]).map_err(|error| error.to_string())
    }

    fn node(&mut self, id: u64, out: &mut impl Write, header: &Value) -> Result<(), String> {
        let document_id = doc_id(header)?;
        let document = self.documents.get(&document_id).ok_or("unknown document")?;
        let node_id = header.get("nodeId").and_then(Value::as_str).unwrap_or("");
        let entry = document.index().get(node_id);
        let response = match entry {
            Some(entry) => json!({
                "id": id,
                "ok": true,
                "node": {
                    "id": entry.id,
                    "kind": entry.kind.as_str(),
                    "label": entry.label,
                    "path": entry.path,
                    "range": {"start": entry.range.start, "end": entry.range.end},
                }
            }),
            None => json!({"id": id, "ok": true, "node": Value::Null}),
        };
        write_frame(out, &response, &[]).map_err(|error| error.to_string())
    }

    fn model(&mut self, id: u64, out: &mut impl Write, header: &Value) -> Result<(), String> {
        let document_id = doc_id(header)?;
        let document = self.documents.get(&document_id).ok_or("unknown document")?;
        let body = serde_json::to_vec(document.model()).map_err(|error| error.to_string())?;
        write_frame(out, &json!({"id": id, "ok": true}), &body).map_err(|error| error.to_string())
    }
}

/// The header lines a diff shows above one pane.
fn diff_header(document: &Document) -> DiffHeader {
    let model = document.model();
    DiffHeader {
        schema: model.schema.as_ref().map(|schema| schema.release.clone()),
        packages: model
            .packages
            .iter()
            .map(|package| package.path.join("."))
            .collect(),
    }
}

/// One side of `diff.compute`: the document handle plus the label the page shows.
fn diff_side(header: &Value, document: &Document) -> Result<(FileLabel, DiffHeader), String> {
    let name = header
        .get("name")
        .and_then(Value::as_str)
        .ok_or("name is required")?;
    let path = header.get("path").and_then(Value::as_str).unwrap_or(name);
    Ok((
        FileLabel {
            name: name.to_string(),
            path: path.to_string(),
        },
        diff_header(document),
    ))
}

impl Engine {
    /// Builds the diff for two open documents; the shared half of compute and patch.
    fn diff_document(
        &self,
        left_id: u32,
        right_id: u32,
        left_side: &Value,
        right_side: &Value,
        options: &DiffOptions,
    ) -> Result<DiffDocument, String> {
        let left = self
            .documents
            .get(&left_id)
            .ok_or("unknown left document")?;
        let right = self
            .documents
            .get(&right_id)
            .ok_or("unknown right document")?;
        let (left_label, left_inner) = diff_side(left_side, left)?;
        let (right_label, right_inner) = diff_side(right_side, right)?;
        let left_lookup = |id: &str| left.index().get(id).map(|entry| entry.range);
        let right_lookup = |id: &str| right.index().get(id).map(|entry| entry.range);
        Ok(build_diff_document(
            DiffSide {
                label: left_label,
                header: left_inner,
                rows: left.rows(),
                range: &left_lookup,
            },
            DiffSide {
                label: right_label,
                header: right_inner,
                rows: right.rows(),
                range: &right_lookup,
            },
            options,
        ))
    }

    fn copy_plan(&mut self, id: u64, out: &mut impl Write, header: &Value) -> Result<(), String> {
        let target_id = header
            .get("targetDocId")
            .and_then(Value::as_u64)
            .ok_or("targetDocId is required")? as u32;
        let target = self.documents.get(&target_id).ok_or("unknown document")?;
        let spec: CopySpec =
            serde_json::from_value(header.clone()).map_err(|error| error.to_string())?;
        let kind = header.get("kind").and_then(Value::as_str).unwrap_or("copy");
        let plan = if kind == "delete" {
            plan_delete(target.text(), spec.target)
        } else {
            let source_id = header
                .get("sourceDocId")
                .and_then(Value::as_u64)
                .ok_or("sourceDocId is required")? as u32;
            let source = self
                .documents
                .get(&source_id)
                .ok_or("unknown source document")?;
            plan_copy(target.text(), source.text(), &spec)
        };
        let body = serde_json::to_vec(&plan).map_err(|error| error.to_string())?;
        write_frame(out, &json!({"id": id, "ok": true}), &body).map_err(|error| error.to_string())
    }

    fn doc_search(&mut self, id: u64, out: &mut impl Write, header: &Value) -> Result<(), String> {
        let document_id = doc_id(header)?;
        let document = self
            .documents
            .get_mut(&document_id)
            .ok_or("unknown document")?;
        let query = header
            .get("query")
            .and_then(Value::as_str)
            .ok_or("query is required")?;
        let options = search_options(header)?;
        let result = document.search(query, &options).map_err(search_error)?;
        let body = serde_json::to_vec(&result).map_err(|error| error.to_string())?;
        write_frame(out, &json!({"id": id, "ok": true}), &body).map_err(|error| error.to_string())
    }

    fn doc_replace(&mut self, id: u64, out: &mut impl Write, header: &Value) -> Result<(), String> {
        let document_id = doc_id(header)?;
        let document = self.documents.get(&document_id).ok_or("unknown document")?;
        let request: ReplaceRequest =
            serde_json::from_value(header.clone()).map_err(|error| error.to_string())?;
        let result = plan_replace(document, &request);
        let body = serde_json::to_vec(&result).map_err(|error| error.to_string())?;
        write_frame(out, &json!({"id": id, "ok": true}), &body).map_err(|error| error.to_string())
    }

    fn diff_search(&mut self, id: u64, out: &mut impl Write, header: &Value) -> Result<(), String> {
        let left = header.get("left").ok_or("left is required")?;
        let right = header.get("right").ok_or("right is required")?;
        let left_id = left
            .get("docId")
            .and_then(Value::as_u64)
            .ok_or("left.docId is required")? as u32;
        let right_id = right
            .get("docId")
            .and_then(Value::as_u64)
            .ok_or("right.docId is required")? as u32;
        let query = header
            .get("query")
            .and_then(Value::as_str)
            .ok_or("query is required")?;
        let options = search_options(header)?;
        let changes_only = header
            .get("changesOnly")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let Some(baseline) = self.last_diff.as_ref() else {
            return Err("no_baseline: no comparison has been computed".to_string());
        };
        if baseline.left_id != left_id || baseline.right_id != right_id {
            return Err("no_baseline: the comparison changed; reload it".to_string());
        }
        let result =
            search_diff(&baseline.document, query, &options, changes_only).map_err(search_error)?;
        let body = serde_json::to_vec(&result).map_err(|error| error.to_string())?;
        write_frame(out, &json!({"id": id, "ok": true}), &body).map_err(|error| error.to_string())
    }

    fn diff_compute(
        &mut self,
        id: u64,
        out: &mut impl Write,
        header: &Value,
    ) -> Result<(), String> {
        let left_side = header.get("left").cloned().ok_or("left is required")?;
        let right_side = header.get("right").cloned().ok_or("right is required")?;
        let left_id = left_side
            .get("docId")
            .and_then(Value::as_u64)
            .ok_or("left.docId is required")? as u32;
        let right_id = right_side
            .get("docId")
            .and_then(Value::as_u64)
            .ok_or("right.docId is required")? as u32;
        let options: DiffOptions = header
            .get("options")
            .cloned()
            .map(serde_json::from_value)
            .transpose()
            .map_err(|error| error.to_string())?
            .unwrap_or_default();
        let document = self.diff_document(left_id, right_id, &left_side, &right_side, &options)?;
        self.last_diff = Some(DiffBaseline {
            left_id,
            right_id,
            left_header: left_side,
            right_header: right_side,
            left_len: self
                .documents
                .get(&left_id)
                .map(Document::text_len)
                .unwrap_or(0),
            right_len: self
                .documents
                .get(&right_id)
                .map(Document::text_len)
                .unwrap_or(0),
            options,
            document,
        });
        let baseline = self.last_diff.as_ref().expect("just stored");
        stream_diff(out, id, &baseline.document)
    }

    /// One copy later: return the rows it changed, or why a rebuild is required.
    fn diff_patch(&mut self, id: u64, out: &mut impl Write, header: &Value) -> Result<(), String> {
        let left_side = header.get("left").ok_or("left is required")?;
        let right_side = header.get("right").ok_or("right is required")?;
        let left_id = left_side
            .get("docId")
            .and_then(Value::as_u64)
            .ok_or("left.docId is required")? as u32;
        let right_id = right_side
            .get("docId")
            .and_then(Value::as_u64)
            .ok_or("right.docId is required")? as u32;
        let edit = header.get("edit").ok_or("edit is required")?;
        let side = match edit.get("side").and_then(Value::as_str) {
            Some("left") => PatchSide::Left,
            Some("right") => PatchSide::Right,
            _ => return Err("edit.side must be left or right".to_string()),
        };
        let start = edit
            .get("start")
            .and_then(Value::as_u64)
            .ok_or("edit.start is required")? as u32;
        let end = edit
            .get("end")
            .and_then(Value::as_u64)
            .ok_or("edit.end is required")? as u32;
        if end < start {
            return Err("edit.end is before edit.start".to_string());
        }
        let text = edit.get("text").and_then(Value::as_str).unwrap_or("");
        let by = arxml_core::ecuc::text::utf16_len(text) as i64 - (end - start) as i64;
        let Some(baseline) = self.last_diff.take() else {
            return unpatchable(out, id, "no-baseline");
        };
        if baseline.left_id != left_id || baseline.right_id != right_id {
            return unpatchable(out, id, "no-baseline");
        }
        // The engine's text must have advanced by exactly the edit the host reports;
        // anything else means a change slipped past the panel.
        let left_len = self
            .documents
            .get(&left_id)
            .map(Document::text_len)
            .unwrap_or(0) as i64;
        let right_len = self
            .documents
            .get(&right_id)
            .map(Document::text_len)
            .unwrap_or(0) as i64;
        let expected_left = match side {
            PatchSide::Left => baseline.left_len as i64 + by,
            PatchSide::Right => baseline.left_len as i64,
        };
        let expected_right = match side {
            PatchSide::Right => baseline.right_len as i64 + by,
            PatchSide::Left => baseline.right_len as i64,
        };
        if left_len != expected_left || right_len != expected_right {
            self.last_diff = Some(baseline);
            return unpatchable(out, id, "stale-baseline");
        }
        let rebuilt = self.diff_document(
            left_id,
            right_id,
            &baseline.left_header,
            &baseline.right_header,
            &baseline.options,
        )?;
        let applied = AppliedEdit {
            side,
            start,
            end,
            by,
        };
        match patch_between(&baseline.document, &rebuilt, applied) {
            PatchOutcome::Patch(patch) => {
                // The next copy measures against the rebuilt document.
                self.last_diff = Some(DiffBaseline {
                    document: rebuilt,
                    ..baseline
                });
                // The patch is row data, so it travels in the body, not the header.
                let body = serde_json::to_vec(&patch).map_err(|error| error.to_string())?;
                write_frame(out, &json!({"id": id, "ok": true, "patch": true}), &body)
                    .map_err(|error| error.to_string())
            }
            PatchOutcome::Unpatchable(reason) => {
                self.last_diff = Some(baseline);
                unpatchable(out, id, reason)
            }
        }
    }
}

fn unpatchable(out: &mut impl Write, id: u64, reason: &str) -> Result<(), String> {
    write_frame(
        out,
        &json!({"id": id, "ok": true, "patch": Value::Null, "reason": reason}),
        &[],
    )
    .map_err(|error| error.to_string())
}

/// Row frames never carry the last flag: the envelope is the last frame, so a client
/// that resolves on the final chunk always has the headers and summary.
fn stream_diff(out: &mut impl Write, id: u64, document: &DiffDocument) -> Result<(), String> {
    let total = document.rows.len();
    let mut seq = 0usize;
    for chunk in document.rows.chunks(ROWS_PER_CHUNK) {
        let body = serde_json::to_vec(chunk).map_err(|error| error.to_string())?;
        write_frame(
            out,
            &json!({"id": id, "ok": true, "chunk": {"seq": seq, "last": false, "total": total}}),
            &body,
        )
        .map_err(|error| error.to_string())?;
        seq += chunk.len();
    }
    let envelope = json!({
        "id": id,
        "ok": true,
        "chunk": {"seq": total, "last": true, "total": total},
        "document": {
            "left": document.left,
            "right": document.right,
            "leftHeader": document.left_header,
            "rightHeader": document.right_header,
            "labels": document.labels,
            "summary": document.summary,
            "semanticSkipped": document.semantic_skipped,
            "semanticLimitReason": document.semantic_limit_reason,
        }
    });
    write_frame(out, &envelope, &[]).map_err(|error| error.to_string())
}

fn doc_id(header: &Value) -> Result<u32, String> {
    header
        .get("docId")
        .and_then(Value::as_u64)
        .map(|value| value as u32)
        .ok_or_else(|| "docId is required".to_string())
}

fn upload_id(header: &Value) -> Result<u32, String> {
    header
        .get("uploadId")
        .and_then(Value::as_u64)
        .map(|value| value as u32)
        .ok_or_else(|| "uploadId is required".to_string())
}

fn text_header(header: &Value) -> Result<(&str, i64), String> {
    let uri = header
        .get("uri")
        .and_then(Value::as_str)
        .ok_or_else(|| "uri is required".to_string())?;
    let version = header
        .get("version")
        .and_then(Value::as_i64)
        .ok_or_else(|| "version is required".to_string())?;
    Ok((uri, version))
}

fn text_offset(header: &Value) -> Result<u32, String> {
    header
        .get("offset")
        .and_then(Value::as_u64)
        .map(|value| value as u32)
        .ok_or_else(|| "offset is required".to_string())
}

fn text_document<'a>(
    texts: &'a arxml_core::text::TextCache,
    uri: &str,
    version: i64,
) -> Result<&'a arxml_core::text::TextDocument, String> {
    let document = texts.get(uri).ok_or("text document is not open")?;
    if document.version != version {
        return Err("text document version is stale".to_string());
    }
    Ok(document)
}

fn search_options(header: &Value) -> Result<SearchOptions, String> {
    header
        .get("options")
        .cloned()
        .map(serde_json::from_value)
        .transpose()
        .map_err(|error| error.to_string())
        .map(|options| options.unwrap_or_default())
}

fn search_error(error: arxml_core::search::SearchError) -> String {
    format!("invalid_regex: {}", error.message)
}

fn row_options(header: &Value) -> Result<RowOptions, String> {
    header
        .get("options")
        .cloned()
        .map(serde_json::from_value)
        .transpose()
        .map_err(|error| error.to_string())
        .map(|options| options.unwrap_or_default())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn engine() -> Engine {
        Engine::new()
    }

    /// Parses the engine's framed output into `(header, body)` pairs.
    fn frames(bytes: &[u8]) -> Vec<(Value, Vec<u8>)> {
        let mut rest = bytes;
        let mut frames = Vec::new();
        while rest.len() >= 6 {
            let payload = u32::from_le_bytes(rest[..4].try_into().unwrap()) as usize;
            let frame = &rest[4..4 + payload];
            let header_len = u16::from_le_bytes(frame[..2].try_into().unwrap()) as usize;
            let header: Value = serde_json::from_slice(&frame[2..2 + header_len]).unwrap();
            frames.push((header, frame[2 + header_len..].to_vec()));
            rest = &rest[4 + payload..];
        }
        frames
    }

    fn row_bodies(bytes: &[u8]) -> Vec<Value> {
        frames(bytes)
            .into_iter()
            .flat_map(|(_, body)| serde_json::from_slice::<Vec<Value>>(&body).unwrap())
            .collect()
    }

    #[test]
    fn load_parses_text_and_snapshot_returns_the_projection() {
        let mut engine = engine();
        let uri = "file:///synthetic.arxml";
        let text = include_str!("../../../examples/synthetic-ecuc.arxml");
        let mut out = Vec::new();
        engine
            .workspace_load(1, &mut out, &json!({"uri": uri}), text.as_bytes())
            .unwrap();
        let loaded: FileIndex = serde_json::from_slice(&frames(&out)[0].1).unwrap();
        assert_eq!(loaded.uri, uri);
        assert!(!loaded.elements.is_empty());

        let mut snapshot_out = Vec::new();
        engine.workspace_snapshot(2, &mut snapshot_out).unwrap();
        let files: Vec<FileIndex> = frames(&snapshot_out)
            .into_iter()
            .flat_map(|(_, body)| serde_json::from_slice::<Vec<FileIndex>>(&body).unwrap())
            .collect();
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].uri, uri);
    }

    #[test]
    fn load_many_resets_once_then_keeps_the_accumulated_workspace() {
        let mut engine = engine();
        let text = include_str!("../../../examples/synthetic-ecuc.arxml");
        let mut out = Vec::new();
        let reset =
            serde_json::to_vec(&vec![json!({"uri": "file:///a.arxml", "text": text})]).unwrap();
        engine
            .workspace_load_many(1, &mut out, &json!({"reset": true}), &reset)
            .unwrap();
        let mut out = Vec::new();
        let next =
            serde_json::to_vec(&vec![json!({"uri": "file:///b.arxml", "text": text})]).unwrap();
        engine
            .workspace_load_many(2, &mut out, &json!({"reset": false}), &next)
            .unwrap();
        assert_eq!(engine.workspace.size(), 2);
    }

    #[test]
    fn chunked_index_load_assembles_text_and_projects() {
        let mut engine = engine();
        let uri = "file:///chunked.arxml";
        let text = include_str!("../../../examples/synthetic-ecuc.arxml");
        let split = text.char_indices().nth(text.chars().count() / 2).unwrap().0;
        let mut begin_out = Vec::new();
        engine
            .load_begin(1, &mut begin_out, &json!({"uri": uri}))
            .unwrap();
        let upload_id = frames(&begin_out)[0].0["uploadId"].as_u64().unwrap();
        let mut chunk_out = Vec::new();
        engine
            .upload_chunk(
                2,
                &mut chunk_out,
                &json!({"uploadId": upload_id, "seq": 0}),
                text[..split].as_bytes(),
            )
            .unwrap();
        assert_eq!(frames(&chunk_out)[0].0["received"].as_u64(), Some(split as u64));
        engine
            .upload_chunk(
                3,
                &mut chunk_out,
                &json!({"uploadId": upload_id, "seq": 1}),
                text[split..].as_bytes(),
            )
            .unwrap();
        let mut end_out = Vec::new();
        engine
            .load_end(4, &mut end_out, &json!({"uploadId": upload_id}))
            .unwrap();
        let body: Vec<u8> = frames(&end_out).into_iter().flat_map(|(_, body)| body).collect();
        let loaded: FileIndex = serde_json::from_slice(&body).unwrap();
        assert_eq!(loaded.uri, uri);
        assert!(!loaded.elements.is_empty());
        let restored = engine.workspace.file(uri).unwrap();
        assert_eq!(restored.elements.len(), loaded.elements.len());
    }

    #[test]
    fn workspace_upsert_restores_a_projection_without_text() {
        let mut engine = engine();
        let uri = "file:///restored.arxml";
        let text = include_str!("../../../examples/synthetic-ecuc.arxml");
        let file = arxml_core::index::build_file_index(uri, text);
        let mut out = Vec::new();
        let body = serde_json::to_vec(&file).unwrap();
        engine.workspace_upsert(1, &mut out, &body).unwrap();
        let restored = engine.workspace.file(uri).unwrap();
        assert_eq!(restored.elements.len(), file.elements.len());
        assert_eq!(engine.workspace.size(), 1);
    }

    #[test]
    fn rows_annotate_definition_metadata_from_the_engine_workspace() {
        let mut engine = engine();
        let defs = "file:///synthetic-module-def.arxml";
        let values = "file:///synthetic-ecuc.arxml";
        let defs_text = include_str!("../../../examples/synthetic-module-def.arxml");
        let values_text = include_str!("../../../examples/synthetic-ecuc.arxml");
        engine.workspace.upsert_text(defs, defs_text);
        engine.workspace.upsert_text(values, values_text);
        let mut out = Vec::new();
        engine
            .store_document(
                1,
                &mut out,
                values_text.to_string(),
                RowOptions::default(),
                Some(values.to_string()),
            )
            .unwrap();
        let mut rows_out = Vec::new();
        engine
            .rows(
                2,
                &mut rows_out,
                &json!({"docId": 1, "options": {"sort": "all"}}),
            )
            .unwrap();
        let rows = row_bodies(&rows_out);
        assert!(!rows.is_empty());
        assert!(
            rows.iter().any(|row| row["definition"].is_object()),
            "at least one row resolves its DEFINITION-REF in the engine workspace"
        );
    }

    #[test]
    fn update_patches_keep_engine_definition_metadata() {
        let mut engine = engine();
        let defs = "file:///synthetic-module-def.arxml";
        let values = "file:///synthetic-ecuc.arxml";
        let defs_text = include_str!("../../../examples/synthetic-module-def.arxml");
        let values_text = include_str!("../../../examples/synthetic-ecuc.arxml");
        engine.workspace.upsert_text(defs, defs_text);
        engine.workspace.upsert_text(values, values_text);
        let mut out = Vec::new();
        engine
            .store_document(
                1,
                &mut out,
                values_text.to_string(),
                RowOptions::default(),
                Some(values.to_string()),
            )
            .unwrap();
        // A changed row is annotated through the same helper as the full store.
        let mut rows = vec![Row {
            kind: "module".to_string(),
            definition_ref: "/Synthetic/SampleModuleDef".to_string(),
            ..Default::default()
        }];
        engine.annotate_rows(Some(values), &mut rows);
        assert!(rows[0].definition.is_some());
    }

    #[test]
    fn too_large_errors_carry_a_code() {
        let frame = failure_frame(7, "document exceeds the 512 MiB cap".to_string());
        assert_eq!(frame["code"], "too_large");
        assert_eq!(frame["id"], 7);
    }

    #[test]
    fn chunked_open_assembles_utf8_across_a_split_character() {
        let mut engine = engine();
        let mut out = Vec::new();
        engine
            .open_begin(1, &mut out, &json!({"options": {"sort": "all"}}))
            .unwrap();
        let text = "Ã©-data";
        let bytes = text.as_bytes();
        engine
            .upload_chunk(2, &mut out, &json!({"uploadId": 1, "seq": 0}), &bytes[..1])
            .unwrap();
        engine
            .upload_chunk(3, &mut out, &json!({"uploadId": 1, "seq": 1}), &bytes[1..])
            .unwrap();
        engine
            .open_end(4, &mut out, &json!({"uploadId": 1}))
            .unwrap();
        assert_eq!(engine.documents.get(&1).unwrap().text().as_str(), text);
        assert!(engine.uploads.is_empty());
    }

    #[test]
    fn out_of_order_chunk_removes_the_upload() {
        let mut engine = engine();
        let mut out = Vec::new();
        engine.open_begin(1, &mut out, &json!({})).unwrap();
        let error = engine
            .upload_chunk(2, &mut out, &json!({"uploadId": 1, "seq": 1}), b"x")
            .unwrap_err();
        assert!(error.contains("out of order"));
        assert!(engine.uploads.is_empty());
        assert!(engine
            .upload_chunk(3, &mut out, &json!({"uploadId": 1, "seq": 0}), b"x")
            .is_err());
    }

    #[test]
    fn invalid_utf8_at_end_leaves_no_document() {
        let mut engine = engine();
        let mut out = Vec::new();
        engine.open_begin(1, &mut out, &json!({})).unwrap();
        engine
            .upload_chunk(2, &mut out, &json!({"uploadId": 1, "seq": 0}), &[0xff])
            .unwrap();
        let error = engine
            .open_end(3, &mut out, &json!({"uploadId": 1}))
            .unwrap_err();
        assert!(error.contains("UTF-8"));
        assert!(engine.documents.is_empty());
        assert!(engine.uploads.is_empty());
    }

    #[test]
    fn chunked_resync_replaces_the_document_text() {
        let mut engine = engine();
        let mut out = Vec::new();
        engine
            .store_document(1, &mut out, "old".to_string(), RowOptions::default(), None)
            .unwrap();
        engine
            .resync_begin(2, &mut out, &json!({"docId": 1}))
            .unwrap();
        engine
            .upload_chunk(3, &mut out, &json!({"uploadId": 1, "seq": 0}), b"new")
            .unwrap();
        engine
            .resync_end(4, &mut out, &json!({"uploadId": 1}))
            .unwrap();
        assert_eq!(engine.documents.get(&1).unwrap().text().as_str(), "new");
    }

    #[test]
    fn chunked_json_splits_by_bytes_and_reassembles() {
        let value: Vec<String> = (0..200)
            .map(|index| format!("row-{index:04}-{}", "x".repeat(40)))
            .collect();
        let expected = serde_json::to_vec(&value).unwrap();
        let mut out = Vec::new();
        write_json_chunked_with_budget(&mut out, 7, &value, 64).unwrap();
        let mut cursor = std::io::Cursor::new(out);
        let mut frames = Vec::new();
        while let Some(frame) = read_frame(&mut cursor).unwrap() {
            frames.push(frame);
        }
        assert!(frames.len() > 1, "the value must span several frames");
        let mut joined = Vec::new();
        for (index, frame) in frames.iter().enumerate() {
            assert!(
                frame.body.len() <= 64,
                "frame {index} carries {} bytes",
                frame.body.len()
            );
            assert_eq!(frame.header["id"], 7);
            assert_eq!(frame.header["chunk"]["seq"], index);
            assert_eq!(frame.header["chunk"]["last"], index + 1 == frames.len());
            assert_eq!(frame.header["chunk"]["total"], frames.len());
            joined.extend_from_slice(&frame.body);
        }
        assert_eq!(joined, expected);
        assert_eq!(
            serde_json::from_slice::<Vec<String>>(&joined).unwrap(),
            value
        );
    }

    #[test]
    fn chunked_json_keeps_an_empty_array_in_one_frame() {
        let empty: Vec<u8> = Vec::new();
        let mut out = Vec::new();
        write_json_chunked_with_budget(&mut out, 8, &empty, 64).unwrap();
        let mut cursor = std::io::Cursor::new(out);
        let frame = read_frame(&mut cursor).unwrap().expect("one frame");
        assert_eq!(frame.body, b"[]");
        assert_eq!(frame.header["chunk"]["last"], true);
        assert_eq!(frame.header["chunk"]["total"], 1);
        assert!(read_frame(&mut cursor).unwrap().is_none());
    }
}
