//! Workspace-index golden cases for the Rust port.
//!
//! The answers are generated from the TypeScript `WorkspaceIndex` oracle and
//! committed in `tests/golden/index/workspace.json`. The TypeScript parity test
//! recomputes the same answers, so both implementations are pinned to one file.
//! File discovery stays in the host for this task; the fixtures are compiled in.

use arxml_core::index::{
    build_file_index, compile_excludes, decode, detect_encoding, FileIndex, WorkspaceIndex,
};
use serde::Deserialize;
use serde_json::Value;

#[path = "support/parity.rs"]
mod parity;

const GOLDEN: &str = include_str!("golden/index/workspace.json");

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Golden {
    fixtures: Vec<FixtureEntry>,
    mutations: Vec<Mutation>,
    queries: Vec<Query>,
    excludes: Vec<ExcludeCase>,
    encodings: Vec<EncodingCase>,
    decodes: Vec<DecodeCase>,
}

#[derive(Deserialize)]
struct FixtureEntry {
    uri: String,
    fixture: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Mutation {
    uri: String,
    path: String,
    definition_ref: String,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum Query {
    Element {
        path: String,
        result: Value,
    },
    ResolveTarget {
        path: String,
        #[serde(default)]
        dest: Option<String>,
        #[serde(default, rename = "sourceFile")]
        source_file: Option<String>,
        result: Value,
    },
    ResolveReferenceAt {
        uri: String,
        index: usize,
        result: Value,
    },
    ReferencesForAt {
        uri: String,
        index: usize,
        /// Present in the golden so the TypeScript test can ask with a fresh
        /// host-built element; Rust matches by range either way.
        #[serde(default, rename = "clone")]
        #[allow(dead_code)]
        cloned: bool,
        result: Value,
    },
    DefinitionEntry {
        path: String,
        result: Value,
    },
    DefinitionCandidateCount {
        path: String,
        result: Value,
    },
    DefinitionInfo {
        #[serde(rename = "definitionRef")]
        definition_ref: String,
        result: Value,
    },
    DefinitionUsers {
        path: String,
        result: Value,
    },
    Stats {
        result: Value,
    },
    FileList {
        result: Value,
    },
    PackageSources {
        result: Value,
    },
}

impl Query {
    fn kind(&self) -> &'static str {
        match self {
            Query::Element { .. } => "element",
            Query::ResolveTarget { .. } => "resolveTarget",
            Query::ResolveReferenceAt { .. } => "resolveReferenceAt",
            Query::ReferencesForAt { .. } => "referencesForAt",
            Query::DefinitionEntry { .. } => "definitionEntry",
            Query::DefinitionCandidateCount { .. } => "definitionCandidateCount",
            Query::DefinitionInfo { .. } => "definitionInfo",
            Query::DefinitionUsers { .. } => "definitionUsers",
            Query::Stats { .. } => "stats",
            Query::FileList { .. } => "fileList",
            Query::PackageSources { .. } => "packageSources",
        }
    }
}

#[derive(Deserialize)]
struct ExcludeCase {
    patterns: Vec<String>,
    paths: Vec<String>,
    matches: Vec<bool>,
}

#[derive(Deserialize)]
struct EncodingCase {
    bytes: Vec<u8>,
    detected: Option<arxml_core::index::DetectedEncoding>,
}

#[derive(Deserialize)]
struct DecodeCase {
    bytes: Vec<u8>,
    text: String,
}

fn fixture_text(name: &str) -> &'static str {
    match name {
        "index/values.arxml" => include_str!("../../../src/test/fixtures/index/values.arxml"),
        "index/module-def.arxml" => {
            include_str!("../../../src/test/fixtures/index/module-def.arxml")
        }
        "suffixes.arxml" => include_str!("../../../src/test/fixtures/suffixes.arxml"),
        "references.arxml" => include_str!("../../../src/test/fixtures/references.arxml"),
        other => panic!("unknown golden fixture {other}"),
    }
}

fn build_files(golden: &Golden) -> Vec<FileIndex> {
    let mut files: Vec<FileIndex> = golden
        .fixtures
        .iter()
        .map(|entry| build_file_index(&entry.uri, fixture_text(&entry.fixture)))
        .collect();
    for mutation in &golden.mutations {
        for file in files.iter_mut().filter(|file| file.uri == mutation.uri) {
            for element in &mut file.elements {
                if element.path.as_deref() == Some(mutation.path.as_str()) {
                    element.definition_ref = Some(mutation.definition_ref.clone());
                }
            }
        }
    }
    files
}

fn answer(index: &mut WorkspaceIndex, query: &Query) -> Value {
    match query {
        Query::Element { path, .. } => serde_json::to_value(index.element(path)).expect("element"),
        Query::ResolveTarget {
            path,
            dest,
            source_file,
            ..
        } => serde_json::to_value(index.resolve_target(
            path,
            dest.as_deref(),
            source_file.as_deref(),
        ))
        .expect("resolve target"),
        Query::ResolveReferenceAt { uri, index: at, .. } => {
            let reference = index.file(uri).expect("indexed file").references[*at].clone();
            serde_json::to_value(index.resolve_reference(&reference)).expect("resolve reference")
        }
        Query::ReferencesForAt { uri, index: at, .. } => {
            let element = index.file(uri).expect("indexed file").elements[*at].clone();
            serde_json::to_value(index.references_for(&element)).expect("references for")
        }
        Query::DefinitionEntry { path, .. } => {
            serde_json::to_value(index.definition_entry(path)).expect("definition entry")
        }
        Query::DefinitionCandidateCount { path, .. } => {
            serde_json::to_value(index.definition_candidate_count(path)).expect("candidate count")
        }
        Query::DefinitionInfo { definition_ref, .. } => {
            serde_json::to_value(arxml_core::index::resolve_definition(index, definition_ref))
                .expect("definition info")
        }
        Query::DefinitionUsers { path, .. } => {
            serde_json::to_value(index.definition_users(path)).expect("definition users")
        }
        Query::Stats { .. } => serde_json::to_value(index.stats()).expect("stats"),
        Query::FileList { .. } => Value::Array(
            index
                .file_list()
                .into_iter()
                .map(|file| Value::String(file.uri.clone()))
                .collect(),
        ),
        Query::PackageSources { .. } => {
            let mut map = serde_json::Map::new();
            for (path, sources) in index.package_sources() {
                map.insert(
                    path,
                    serde_json::to_value(sources).expect("package sources"),
                );
            }
            Value::Object(map)
        }
    }
}

fn assert_answers(index: &mut WorkspaceIndex, golden: &Golden, mode: &str) {
    for (query_index, query) in golden.queries.iter().enumerate() {
        let expected = match query {
            Query::Element { result, .. }
            | Query::ResolveTarget { result, .. }
            | Query::ResolveReferenceAt { result, .. }
            | Query::ReferencesForAt { result, .. }
            | Query::DefinitionEntry { result, .. }
            | Query::DefinitionCandidateCount { result, .. }
            | Query::DefinitionInfo { result, .. }
            | Query::DefinitionUsers { result, .. }
            | Query::Stats { result }
            | Query::FileList { result }
            | Query::PackageSources { result } => result,
        };
        let actual = answer(index, query);
        if &actual == expected {
            continue;
        }
        let id = format!("workspace:{mode}:{query_index}:{}", query.kind());
        assert!(
            parity::is_recorded(&id),
            "unrecorded index parity difference at {id}; if intentional, add it to src/test/parity/intentional-differences.json"
        );
    }
}

fn golden() -> Golden {
    serde_json::from_str(GOLDEN).expect("workspace golden parses")
}

#[test]
fn a_full_replace_matches_the_typescript_workspace_index() {
    let golden = golden();
    let mut index = WorkspaceIndex::new();
    index.replace_all(build_files(&golden));
    assert_answers(&mut index, &golden, "replaceAll");
}

#[test]
fn shape_preserving_upserts_keep_the_incremental_reverse_map() {
    let golden = golden();
    let files = build_files(&golden);
    let mut index = WorkspaceIndex::new();
    index.replace_all(files.clone());
    assert_answers(&mut index, &golden, "replaceAll before upsert");
    for file in files {
        index.upsert(file);
    }
    assert_answers(&mut index, &golden, "upsert");
    assert_eq!(
        index.reference_map_build_count(),
        1,
        "a shape-preserving upsert must not rebuild the reverse map"
    );
}

#[test]
fn upserts_from_an_empty_index_match_the_golden_answers() {
    let golden = golden();
    let mut index = WorkspaceIndex::new();
    for file in build_files(&golden) {
        index.upsert(file);
    }
    assert_answers(&mut index, &golden, "fromEmpty");
}

#[test]
fn updated_content_matches_a_fresh_full_rebuild() {
    let golden = golden();
    let files = build_files(&golden);
    let mut index = WorkspaceIndex::new();
    index.replace_all(files.clone());
    assert_answers(&mut index, &golden, "before changed upsert");

    let replacement =
        build_file_index("file:///references-b.arxml", fixture_text("suffixes.arxml"));
    index.upsert(replacement.clone());

    let mut rebuilt = WorkspaceIndex::new();
    let mut replaced = files;
    replaced.retain(|file| file.uri != replacement.uri);
    replaced.push(replacement);
    rebuilt.replace_all(replaced);

    for query in &golden.queries {
        if query_uri(query) == Some("file:///references-b.arxml") {
            continue;
        }
        assert_eq!(
            answer(&mut index, query),
            answer(&mut rebuilt, query),
            "changed upsert differs from a full rebuild"
        );
    }
}

#[test]
fn removal_matches_a_fresh_full_rebuild() {
    let golden = golden();
    let files = build_files(&golden);
    let removed = "file:///suffixes.arxml";
    let mut index = WorkspaceIndex::new();
    index.replace_all(files.clone());
    assert!(index.remove(removed));

    let mut rebuilt = WorkspaceIndex::new();
    rebuilt.replace_all(
        files
            .into_iter()
            .filter(|file| file.uri != removed)
            .collect(),
    );

    for query in &golden.queries {
        if query_uri(query) == Some(removed) {
            continue;
        }
        assert_eq!(
            answer(&mut index, query),
            answer(&mut rebuilt, query),
            "removal differs from a full rebuild"
        );
    }
}

fn query_uri(query: &Query) -> Option<&str> {
    match query {
        Query::ResolveReferenceAt { uri, .. } | Query::ReferencesForAt { uri, .. } => Some(uri),
        _ => None,
    }
}

#[test]
fn exclude_globs_match_the_typescript_matcher() {
    let golden = golden();
    for entry in &golden.excludes {
        let matcher = compile_excludes(&entry.patterns);
        let matches: Vec<bool> = entry
            .paths
            .iter()
            .map(|relative| matcher.is_excluded(relative))
            .collect();
        assert_eq!(matches, entry.matches);
    }
}

#[test]
fn encoding_detection_and_decoding_match_the_golden_cases() {
    let golden = golden();
    for entry in &golden.encodings {
        assert_eq!(
            detect_encoding(&entry.bytes),
            entry.detected,
            "encoding detection differs for {:?}",
            entry.bytes
        );
    }
    for entry in &golden.decodes {
        assert_eq!(
            decode(&entry.bytes).as_deref(),
            Some(entry.text.as_str()),
            "decoding differs for {:?}",
            entry.bytes
        );
    }
}
