//! The in-memory workspace index, the Rust port of
//! `src/core/index/workspaceIndex.ts`.
//!
//! One `FileIndex` per URI. An update replaces exactly one file's contribution;
//! path lookups and the copy-aware reverse-reference map are invalidated lazily
//! and can be advanced incrementally when the file's target shape is unchanged.
//!
//! File discovery and the watcher stay in the host for now; this module owns the
//! data structure and the queries that the engine will serve.

use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use serde::ser::SerializeMap;
use serde::{Serialize, Serializer};

use super::fast_hash::FastMap;
use super::model::{FileIndex, IndexDefinition, IndexElement, IndexReference, IndexStats};
use super::store::StoredFile;

/// One element lookup that did not find a usable target.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ElementRefusal {
    Absent,
    Ambiguous,
    DestMismatch,
}

impl ElementRefusal {
    fn as_str(self) -> &'static str {
        match self {
            Self::Absent => "absent",
            Self::Ambiguous => "ambiguous",
            Self::DestMismatch => "dest-mismatch",
        }
    }
}

/// One element lookup, with the refusal reason and copy list kept for the caller.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ElementResolution {
    Found {
        element: IndexElement,
        copies: Vec<IndexElement>,
    },
    Refused {
        reason: ElementRefusal,
        path: String,
        element: Option<IndexElement>,
        actual_kind: Option<String>,
    },
}

impl Serialize for ElementResolution {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        match self {
            Self::Found { element, copies } => {
                let mut map = serializer.serialize_map(Some(3))?;
                map.serialize_entry("ok", &true)?;
                map.serialize_entry("element", element)?;
                map.serialize_entry("copies", copies)?;
                map.end()
            }
            Self::Refused {
                reason,
                path,
                element,
                actual_kind,
            } => {
                let extra = usize::from(element.is_some()) + usize::from(actual_kind.is_some());
                let mut map = serializer.serialize_map(Some(3 + extra))?;
                map.serialize_entry("ok", &false)?;
                map.serialize_entry("reason", reason.as_str())?;
                map.serialize_entry("path", path)?;
                if let Some(element) = element {
                    map.serialize_entry("element", element)?;
                }
                if let Some(actual_kind) = actual_kind {
                    map.serialize_entry("actualKind", actual_kind)?;
                }
                map.end()
            }
        }
    }
}

/// One reference lookup that did not resolve.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReferenceRefusal {
    NoTarget,
    Absent,
    Ambiguous,
    DestMismatch,
}

impl ReferenceRefusal {
    fn as_str(self) -> &'static str {
        match self {
            Self::NoTarget => "no-target",
            Self::Absent => "absent",
            Self::Ambiguous => "ambiguous",
            Self::DestMismatch => "dest-mismatch",
        }
    }
}

/// One reference lookup, with the source reference kept for diagnostics.
///
/// The variants mirror the TypeScript union exactly; boxing would obscure the
/// query surface for callers that match on it.
#[allow(clippy::large_enum_variant)]
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ReferenceResolution {
    Found {
        element: IndexElement,
        copies: Vec<IndexElement>,
        reference: IndexReference,
    },
    Refused {
        reason: ReferenceRefusal,
        reference: IndexReference,
        target: Option<String>,
        actual_kind: Option<String>,
    },
}

impl Serialize for ReferenceResolution {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        match self {
            Self::Found {
                element,
                copies,
                reference,
            } => {
                let mut map = serializer.serialize_map(Some(4))?;
                map.serialize_entry("ok", &true)?;
                map.serialize_entry("element", element)?;
                map.serialize_entry("copies", copies)?;
                map.serialize_entry("reference", reference)?;
                map.end()
            }
            Self::Refused {
                reason,
                reference,
                target,
                actual_kind,
            } => {
                let extra = usize::from(target.is_some()) + usize::from(actual_kind.is_some());
                let mut map = serializer.serialize_map(Some(3 + extra))?;
                map.serialize_entry("ok", &false)?;
                map.serialize_entry("reason", reason.as_str())?;
                map.serialize_entry("reference", reference)?;
                if let Some(target) = target {
                    map.serialize_entry("target", target)?;
                }
                if let Some(actual_kind) = actual_kind {
                    map.serialize_entry("actualKind", actual_kind)?;
                }
                map.end()
            }
        }
    }
}

/// One element or reference that uses a definition.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(untagged)]
pub enum DefinitionUser {
    Element(IndexElement),
    Reference(IndexReference),
}

/// The two candidate maps behind path resolution.
#[derive(Clone, Debug)]
struct PathLookup<T> {
    exact: FastMap<String, Vec<T>>,
    suffix: FastMap<String, Vec<T>>,
}

impl<T> Default for PathLookup<T> {
    fn default() -> Self {
        Self {
            exact: FastMap::default(),
            suffix: FastMap::default(),
        }
    }
}

/// Parses independent files across the available cores, preserving input order.
fn parse_files(files: &[(String, String)]) -> Vec<StoredFile> {
    if files.is_empty() {
        return Vec::new();
    }
    let workers = std::thread::available_parallelism()
        .map(|count| count.get())
        .unwrap_or(1)
        .min(files.len());
    if workers <= 1 {
        return files
            .iter()
            .map(|(uri, text)| StoredFile::from_text(uri, text))
            .collect();
    }
    let chunk = files.len().div_ceil(workers);
    let mut slots: Vec<Option<StoredFile>> = (0..files.len()).map(|_| None).collect();
    std::thread::scope(|scope| {
        let mut handles = Vec::with_capacity(workers);
        for (target, chunk_files) in slots.chunks_mut(chunk).zip(files.chunks(chunk)) {
            handles.push(scope.spawn(move || {
                for (slot, (uri, text)) in target.iter_mut().zip(chunk_files) {
                    *slot = Some(StoredFile::from_text(uri, text));
                }
            }));
        }
        for handle in handles {
            handle.join().expect("index parse worker");
        }
    });
    slots
        .into_iter()
        .map(|slot| slot.expect("every file parsed"))
        .collect()
}

/// One reference in the reverse map: its file's insertion slot and its index in
/// that file's reference list. Storing the pair keeps the map small; the value
/// is materialised only when the caller asks for references.
#[derive(Clone, Copy)]
struct ReferenceSlot {
    file: u32,
    index: u32,
}

/// In-memory workspace index over every indexed file.
pub struct WorkspaceIndex {
    files: HashMap<String, StoredFile>,
    /// File insertion order; `fileList` and user/reference walks depend on it.
    order: Vec<String>,
    elements: Option<PathLookup<Rc<IndexElement>>>,
    definitions: Option<PathLookup<IndexDefinition>>,
    lookups_valid: bool,
    /// Bumped on every mutation so a cached reverse map can never outlive a change.
    generation: u64,
    references_by_target: Option<FastMap<String, Vec<ReferenceSlot>>>,
    /// The generation the reverse map was built at.
    references_at: Option<u64>,
    reference_map_builds: usize,
}

impl Default for WorkspaceIndex {
    fn default() -> Self {
        Self::new()
    }
}

impl WorkspaceIndex {
    pub fn new() -> Self {
        Self {
            files: HashMap::new(),
            order: Vec::new(),
            elements: None,
            definitions: None,
            lookups_valid: false,
            generation: 0,
            references_by_target: None,
            references_at: None,
            reference_map_builds: 0,
        }
    }

    /// Replaces one file's contribution.
    pub fn upsert(&mut self, file: FileIndex) {
        self.upsert_stored(StoredFile::from_file(file));
    }

    /// Parses one document and replaces its contribution without building the
    /// owned `FileIndex` element list.
    pub fn upsert_text(&mut self, uri: &str, text: &str) {
        self.upsert_stored(StoredFile::from_text(uri, text));
    }

    fn upsert_stored(&mut self, next: StoredFile) {
        let uri = next.uri.clone();
        let previous = self.files.remove(&uri);
        let slot = self
            .order
            .iter()
            .position(|item| item == &uri)
            .map(|position| position as u32)
            .unwrap_or(self.order.len() as u32);
        let incremental = self.can_update_incrementally(previous.as_ref(), &next);
        self.drop_replaced_contribution(previous.as_ref(), incremental);
        self.apply_lookup_delta(previous.as_ref(), Some(&next));
        self.install_next_contribution(&next, slot, incremental);
        let is_new = previous.is_none();
        self.files.insert(uri.clone(), next);
        if is_new {
            self.order.push(uri);
        }
        self.bump_generation(incremental);
    }

    /// Removes one file's contribution. Returns false when it was not indexed.
    pub fn remove(&mut self, uri: &str) -> bool {
        let Some(previous) = self.files.remove(uri) else {
            return false;
        };
        let incremental = self.can_remove_incrementally(&previous);
        self.drop_replaced_contribution(Some(&previous), incremental);
        self.order.retain(|item| item != uri);
        self.apply_lookup_delta(Some(&previous), None);
        if !incremental {
            self.invalidate_reference_map();
        }
        self.bump_generation(incremental);
        true
    }

    /// Replaces the whole index in one step (a full rebuild).
    pub fn replace_all(&mut self, files: Vec<FileIndex>) {
        self.files.clear();
        self.order.clear();
        for file in files {
            let stored = StoredFile::from_file(file);
            let uri = stored.uri.clone();
            let is_new = !self.files.contains_key(&uri);
            self.files.insert(uri.clone(), stored);
            if is_new {
                self.order.push(uri);
            }
        }
        self.invalidate_lookups();
        self.generation += 1;
    }

    /// Parses every document and replaces the whole index in one step.
    ///
    /// This is the bulk-load path: files are independent, so they parse on the
    /// available cores and land back in input order. A single-core build still
    /// takes the same route and produces the same index.
    pub fn replace_texts(&mut self, files: &[(String, String)]) {
        let parsed = parse_files(files);
        self.files.clear();
        self.order.clear();
        for stored in parsed {
            let uri = stored.uri.clone();
            let is_new = !self.files.contains_key(&uri);
            self.files.insert(uri.clone(), stored);
            if is_new {
                self.order.push(uri);
            }
        }
        self.invalidate_lookups();
        self.generation += 1;
    }

    pub fn clear(&mut self) {
        if self.files.is_empty() {
            return;
        }
        self.files.clear();
        self.order.clear();
        self.invalidate_lookups();
        self.generation += 1;
    }

    pub fn size(&self) -> usize {
        self.files.len()
    }

    /// Monotonic mutation counter, for caches that live outside the index.
    pub fn revision(&self) -> u64 {
        self.generation
    }

    pub fn file(&self, uri: &str) -> Option<FileIndex> {
        self.files.get(uri).map(StoredFile::materialize)
    }

    /// The indexed files in insertion order.
    pub fn file_list(&self) -> Vec<&str> {
        self.order
            .iter()
            .filter_map(|uri| self.files.get(uri).map(|file| file.uri.as_str()))
            .collect()
    }

    pub fn stats(&self) -> IndexStats {
        let mut elements = 0;
        let mut references = 0;
        let mut definitions = 0;
        let mut packages = HashSet::new();
        for uri in &self.order {
            let Some(file) = self.files.get(uri) else {
                continue;
            };
            elements += file.elements.len();
            references += file.references.len();
            definitions += file.definitions.len();
            packages.extend(file.packages().iter().cloned());
        }
        let packages = packages.len();
        IndexStats {
            files: self.files.len(),
            elements,
            references,
            definitions,
            packages,
        }
    }

    /// Resolves an element by AR path, with the suffix rule.
    pub fn element(&mut self, raw_path: &str) -> Option<&IndexElement> {
        self.ensure_lookups();
        resolve_unique(self.elements.as_ref().expect("lookups built"), raw_path)
            .map(|element| element.as_ref())
    }

    /// Resolves a target path and checks the optional `DEST` kind.
    pub fn resolve_target(
        &mut self,
        raw_path: &str,
        dest: Option<&str>,
        source_file: Option<&str>,
    ) -> ElementResolution {
        self.ensure_lookups();
        self.narrow_target(raw_path, dest, source_file)
    }

    /// Resolves one indexed reference through the workspace index.
    pub fn resolve_reference(&mut self, reference: &IndexReference) -> ReferenceResolution {
        self.ensure_lookups();
        self.resolve_reference_ready(reference)
    }

    /// Every reference that resolves to the same element, in file/start order.
    pub fn references_for(&mut self, target: &IndexElement) -> Vec<IndexReference> {
        self.ensure_reference_map();
        let Some(key) = self.target_key(target) else {
            return Vec::new();
        };
        let mut references: Vec<IndexReference> = self
            .references_by_target
            .as_ref()
            .and_then(|map| map.get(&key))
            .map(|slots| {
                slots
                    .iter()
                    .filter_map(|slot| {
                        let uri = self.order.get(slot.file as usize)?;
                        let file = self.files.get(uri)?;
                        file.references.get(slot.index as usize).cloned()
                    })
                    .collect()
            })
            .unwrap_or_default();
        references.sort_by(compare_references);
        references
    }

    /// Full reverse-map builds, for tests and the benchmark.
    pub fn reference_map_build_count(&self) -> usize {
        self.reference_map_builds
    }

    /// Every element/reference whose own `DEFINITION-REF` resolves to this definition.
    pub fn definition_users(&mut self, definition_path: &str) -> Vec<DefinitionUser> {
        let Some(target) = self.definition_entry(definition_path) else {
            return Vec::new();
        };
        let target_path = target.path.clone();
        let mut referenced = Vec::new();
        for uri in &self.order {
            let Some(file) = self.files.get(uri) else {
                continue;
            };
            for at in 0..file.elements.len() {
                if let Some(reference) = file.elements.definition_ref(at) {
                    push_unique(&mut referenced, reference);
                }
            }
            for reference in &file.references {
                if let Some(reference) = &reference.definition_ref {
                    push_unique(&mut referenced, reference.clone());
                }
            }
        }
        let mut canonical: HashMap<String, Option<String>> = HashMap::new();
        for reference in referenced {
            if canonical.contains_key(&reference) {
                continue;
            }
            let path = self
                .definition_entry(&reference)
                .map(|entry| entry.path.clone());
            canonical.insert(reference, path);
        }

        let mut users = Vec::new();
        for uri in &self.order {
            let Some(file) = self.files.get(uri) else {
                continue;
            };
            for at in 0..file.elements.len() {
                if is_definition_user(
                    file.elements.definition_ref(at).as_deref(),
                    &target_path,
                    &canonical,
                ) {
                    users.push(DefinitionUser::Element(file.elements.element(at)));
                }
            }
            for reference in &file.references {
                if is_definition_user(
                    reference.definition_ref.as_deref(),
                    &target_path,
                    &canonical,
                ) {
                    users.push(DefinitionUser::Reference(reference.clone()));
                }
            }
        }
        users
    }

    /// How many definition bodies share this path (0, 1 or N).
    pub fn definition_candidate_count(&mut self, raw_path: &str) -> usize {
        self.ensure_lookups();
        resolve_detailed(self.definitions.as_ref().expect("lookups built"), raw_path)
            .map_or(0, Vec::len)
    }

    /// The raw definition record for a `DEFINITION-REF`, or nothing when absent/ambiguous.
    pub fn definition_entry(&mut self, raw_path: &str) -> Option<&IndexDefinition> {
        self.ensure_lookups();
        resolve_unique(self.definitions.as_ref().expect("lookups built"), raw_path)
    }

    /// The files that contribute to each `AR-PACKAGE` path (split-package view).
    pub fn package_sources(&self) -> Vec<(String, Vec<String>)> {
        let mut sources: Vec<(String, Vec<String>)> = Vec::new();
        for uri in &self.order {
            let Some(file) = self.files.get(uri) else {
                continue;
            };
            for path in file.packages() {
                if let Some((_, list)) = sources.iter_mut().find(|(candidate, _)| candidate == path)
                {
                    list.push(uri.clone());
                } else {
                    sources.push((path.clone(), vec![uri.clone()]));
                }
            }
        }
        sources
    }

    /// True when only this file's own contribution may be replaced.
    fn can_update_incrementally(&self, previous: Option<&StoredFile>, next: &StoredFile) -> bool {
        if !self.reference_map_current() {
            return false;
        }
        match previous {
            // A new file without targets cannot change any existing resolution.
            None => target_shape(&next.path_view()).is_empty(),
            // Duplicates of one identity resolve through their range order, while
            // the stable key uses declaration order. Only canonical order on both
            // sides keeps those the same element after a shape-preserving update.
            Some(previous) => keeps_canonical_order(&previous.path_view(), &next.path_view()),
        }
    }

    /// True when removing the file cannot change another file's resolution.
    fn can_remove_incrementally(&self, previous: &StoredFile) -> bool {
        self.reference_map_current() && target_shape(&previous.path_view()).is_empty()
    }

    /// The reverse map is current only while it matches the live lookups and generation.
    fn reference_map_current(&self) -> bool {
        self.references_by_target.is_some()
            && self.lookups_ready()
            && self.references_at == Some(self.generation)
    }

    /// Drops the old references before an incremental replacement, using the
    /// lookup state that produced them.
    fn drop_replaced_contribution(&mut self, previous: Option<&StoredFile>, incremental: bool) {
        if !incremental {
            return;
        }
        if let Some(previous) = previous {
            self.remove_reference_contribution(previous);
        }
    }

    /// Adds the new references on the fast path, or invalidates the map otherwise.
    fn install_next_contribution(&mut self, file: &StoredFile, slot: u32, incremental: bool) {
        if incremental {
            self.add_reference_contribution(file, slot);
            return;
        }
        self.invalidate_reference_map();
    }

    /// Advances the mutation counter and keeps a live reverse map current.
    fn bump_generation(&mut self, incremental: bool) {
        self.generation += 1;
        if incremental && self.references_by_target.is_some() {
            self.references_at = Some(self.generation);
        }
    }

    /// Removes one file's references using the lookup state that produced them.
    fn remove_reference_contribution(&mut self, file: &StoredFile) {
        if self.references_by_target.is_none() {
            return;
        }
        let slot = self
            .order
            .iter()
            .position(|uri| uri == &file.uri)
            .unwrap_or(0) as u32;
        let entries = self.resolved_references(file, Some(file));
        let Some(map) = self.references_by_target.as_mut() else {
            return;
        };
        for (key, index) in entries {
            if let Some(slots) = map.get_mut(&key) {
                slots.retain(|item| !(item.file == slot && item.index == index));
            }
        }
    }

    /// Adds one file's references against the current lookup.
    fn add_reference_contribution(&mut self, file: &StoredFile, slot: u32) {
        if self.references_by_target.is_none() {
            return;
        }
        let entries = self.resolved_references(file, Some(file));
        let Some(map) = self.references_by_target.as_mut() else {
            return;
        };
        for (key, index) in entries {
            map.entry(key)
                .or_default()
                .push(ReferenceSlot { file: slot, index });
        }
    }

    /// Resolves one file's references through the live lookup and stable keys.
    /// A reference that no longer resolves is skipped, never guessed.
    fn resolved_references(
        &self,
        file: &StoredFile,
        fallback: Option<&StoredFile>,
    ) -> Vec<(String, u32)> {
        let mut entries = Vec::new();
        for (index, reference) in file.references.iter().enumerate() {
            let ReferenceResolution::Found { element, .. } =
                self.resolve_reference_ready(reference)
            else {
                continue;
            };
            if let Some(key) = self.key_for_target(&element, fallback) {
                entries.push((key, index as u32));
            }
        }
        entries
    }

    /// Applies one file delta to the live maps, or resets them after a failed build.
    fn apply_lookup_delta(&mut self, previous: Option<&StoredFile>, next: Option<&StoredFile>) {
        if !self.lookups_ready() {
            return;
        }
        if let Some(file) = previous {
            let items: Vec<Rc<IndexElement>> =
                file.path_elements().into_iter().map(Rc::new).collect();
            if let (Some(elements), Some(definitions)) =
                (self.elements.as_mut(), self.definitions.as_mut())
            {
                update_lookup_items(
                    elements,
                    &items,
                    |element: &Rc<IndexElement>| element.path.as_deref(),
                    false,
                );
                update_lookup_items(
                    definitions,
                    &file.definitions,
                    |definition| Some(definition.path.as_str()),
                    false,
                );
            }
        }
        if let Some(file) = next {
            let items: Vec<Rc<IndexElement>> =
                file.path_elements().into_iter().map(Rc::new).collect();
            if let (Some(elements), Some(definitions)) =
                (self.elements.as_mut(), self.definitions.as_mut())
            {
                update_lookup_items(
                    elements,
                    &items,
                    |element: &Rc<IndexElement>| element.path.as_deref(),
                    true,
                );
                update_lookup_items(
                    definitions,
                    &file.definitions,
                    |definition| Some(definition.path.as_str()),
                    true,
                );
            }
        }
    }

    fn lookups_ready(&self) -> bool {
        self.lookups_valid && self.elements.is_some() && self.definitions.is_some()
    }

    fn invalidate_lookups(&mut self) {
        self.elements = None;
        self.definitions = None;
        self.lookups_valid = false;
        self.invalidate_reference_map();
    }

    fn ensure_lookups(&mut self) {
        if self.lookups_ready() {
            return;
        }
        self.build_lookups();
    }

    /// Builds both candidate maps in file insertion order.
    fn build_lookups(&mut self) {
        let mut elements = Vec::new();
        let mut definitions = Vec::new();
        for uri in &self.order {
            let Some(file) = self.files.get(uri) else {
                continue;
            };
            elements.extend(file.path_elements().into_iter().map(Rc::new));
            definitions.extend(file.definitions.iter().cloned());
        }
        self.elements = Some(build_lookup(elements, |element| element.path.as_deref()));
        self.definitions = Some(build_lookup(definitions, |definition| {
            Some(definition.path.as_str())
        }));
        self.lookups_valid = true;
    }

    fn ensure_reference_map(&mut self) {
        if self.references_at == Some(self.generation) && self.references_by_target.is_some() {
            return;
        }
        self.build_reference_map();
    }

    fn build_reference_map(&mut self) {
        self.ensure_lookups();
        let mut map: FastMap<String, Vec<ReferenceSlot>> = FastMap::default();
        for (slot, uri) in self.order.iter().enumerate() {
            let Some(file) = self.files.get(uri) else {
                continue;
            };
            for (index, reference) in file.references.iter().enumerate() {
                let ReferenceResolution::Found { element, .. } =
                    self.resolve_reference_ready(reference)
                else {
                    continue;
                };
                let Some(key) = self.key_for_target(&element, None) else {
                    continue;
                };
                map.entry(key).or_default().push(ReferenceSlot {
                    file: slot as u32,
                    index: index as u32,
                });
            }
        }
        map.shrink_to_fit();
        for slots in map.values_mut() {
            slots.shrink_to_fit();
        }
        self.references_by_target = Some(map);
        self.references_at = Some(self.generation);
        self.reference_map_builds += 1;
    }

    fn invalidate_reference_map(&mut self) {
        self.references_by_target = None;
        self.references_at = None;
    }

    /// The stable key for a target. Elements the index does not own (the host
    /// asks with a freshly built element) are matched to the indexed element at
    /// the same range, which keeps Find References working across the boundary.
    fn target_key(&self, target: &IndexElement) -> Option<String> {
        self.key_for_target(target, None)
    }

    fn key_for_target(
        &self,
        target: &IndexElement,
        fallback: Option<&StoredFile>,
    ) -> Option<String> {
        target.path.as_ref()?;
        if let Some(file) = fallback.filter(|file| file.uri == target.file) {
            return file.key_for_range_match(target);
        }
        let file = self.files.get(&target.file)?;
        file.key_for_range_match(target)
    }

    fn narrow_target(
        &self,
        raw_path: &str,
        dest: Option<&str>,
        source_file: Option<&str>,
    ) -> ElementResolution {
        let Some(candidates) =
            resolve_detailed(self.elements.as_ref().expect("lookups built"), raw_path)
        else {
            return ElementResolution::Refused {
                reason: ElementRefusal::Absent,
                path: raw_path.to_string(),
                element: None,
                actual_kind: None,
            };
        };
        let expected = expected_kind(dest);
        let matching: Vec<IndexElement> = candidates
            .iter()
            .filter(|candidate| expected.is_none_or(|kind| candidate.kind == kind))
            .map(|candidate| candidate.as_ref().clone())
            .collect();
        if matching.is_empty() {
            let first = candidates[0].as_ref();
            return ElementResolution::Refused {
                reason: ElementRefusal::DestMismatch,
                path: raw_path.to_string(),
                element: Some(first.clone()),
                actual_kind: Some(first.kind.clone()),
            };
        }
        let Some(copies) = copies_for(&matching, source_file) else {
            return ElementResolution::Refused {
                reason: ElementRefusal::Ambiguous,
                path: raw_path.to_string(),
                element: None,
                actual_kind: None,
            };
        };
        ElementResolution::Found {
            element: copies[0].clone(),
            copies,
        }
    }

    fn resolve_target_ready(
        &self,
        raw_path: &str,
        dest: Option<&str>,
        source_file: Option<&str>,
    ) -> ElementResolution {
        self.narrow_target(raw_path, dest, source_file)
    }

    fn resolve_reference_ready(&self, reference: &IndexReference) -> ReferenceResolution {
        let raw = reference.target_raw_path.as_deref().unwrap_or("");
        if raw.is_empty() {
            return ReferenceResolution::Refused {
                reason: ReferenceRefusal::NoTarget,
                reference: reference.clone(),
                target: None,
                actual_kind: None,
            };
        }
        let resolution =
            self.resolve_target_ready(raw, reference.target_dest.as_deref(), Some(&reference.file));
        match resolution {
            ElementResolution::Found { element, copies } => ReferenceResolution::Found {
                element,
                copies,
                reference: reference.clone(),
            },
            ElementResolution::Refused {
                reason,
                actual_kind,
                ..
            } => ReferenceResolution::Refused {
                reason: match reason {
                    ElementRefusal::Absent => ReferenceRefusal::Absent,
                    ElementRefusal::Ambiguous => ReferenceRefusal::Ambiguous,
                    ElementRefusal::DestMismatch => ReferenceRefusal::DestMismatch,
                },
                reference: reference.clone(),
                target: Some(raw.to_string()),
                actual_kind,
            },
        }
    }
}

fn build_lookup<T: Clone + PartialEq>(
    items: Vec<T>,
    path_of: impl Fn(&T) -> Option<&str>,
) -> PathLookup<T> {
    let mut lookup = PathLookup::default();
    for item in &items {
        if let Some(path) = path_of(item) {
            update_item_paths(&mut lookup, path, item, true);
        }
    }
    lookup
}

/// Applies one item's exact and suffix keys to the lookup maps.
fn update_item_paths<T: Clone + PartialEq>(
    lookup: &mut PathLookup<T>,
    path: &str,
    item: &T,
    add: bool,
) {
    let segments = split_path(path);
    if segments.is_empty() {
        return;
    }
    let exact = format!("/{}", segments.join("/"));
    apply_to_map(&mut lookup.exact, &exact, item, add);
    // The full path is already an exact key; suffix keys start one segment down.
    for start in 1..segments.len() {
        let suffix = format!("/{}", segments[start..].join("/"));
        apply_to_map(&mut lookup.suffix, &suffix, item, add);
    }
}

fn apply_to_map<T: Clone + PartialEq>(
    map: &mut FastMap<String, Vec<T>>,
    key: &str,
    item: &T,
    add: bool,
) {
    if add {
        map.entry(key.to_string()).or_default().push(item.clone());
        return;
    }
    let Some(position) = map
        .get(key)
        .and_then(|list| list.iter().position(|candidate| candidate == item))
    else {
        return;
    };
    let empty = {
        let list = map.get_mut(key).expect("list exists");
        list.remove(position);
        list.is_empty()
    };
    if empty {
        map.remove(key);
    }
}

fn update_lookup_items<T: Clone + PartialEq>(
    lookup: &mut PathLookup<T>,
    items: &[T],
    path_of: impl Fn(&T) -> Option<&str>,
    add: bool,
) {
    for item in items {
        if let Some(path) = path_of(item) {
            update_item_paths(lookup, path, item, add);
        }
    }
}

fn resolve_detailed<'a, T>(lookup: &'a PathLookup<T>, raw_path: &str) -> Option<&'a Vec<T>> {
    let segments = split_path(raw_path);
    for start in 0..segments.len() {
        let candidate = format!("/{}", segments[start..].join("/"));
        if let Some(items) = lookup.exact.get(&candidate) {
            return Some(items);
        }
        if let Some(items) = lookup.suffix.get(&candidate) {
            return Some(items);
        }
    }
    None
}

fn resolve_unique<'a, T>(lookup: &'a PathLookup<T>, raw_path: &str) -> Option<&'a T> {
    let items = resolve_detailed(lookup, raw_path)?;
    (items.len() == 1).then(|| &items[0])
}

fn split_path(path: &str) -> Vec<&str> {
    path.trim()
        .split('/')
        .filter(|segment| !segment.is_empty())
        .collect()
}

/// The ordered target-bearing sequence that the stable keys depend on.
fn target_shape(file: &FileIndex) -> String {
    let mut shape = String::new();
    for element in &file.elements {
        let Some(path) = &element.path else {
            continue;
        };
        shape.push_str(&format!(
            "{}\u{1}{path}\u{1}{}\u{2}",
            element.kind,
            definition_ref_part(element)
        ));
    }
    shape
}

/// Encodes an optional `definitionRef` with absent and empty kept distinct.
fn definition_ref_part(element: &IndexElement) -> &str {
    element.definition_ref.as_deref().unwrap_or("\u{3}")
}

/// True when every duplicate of one identity is declared in range order.
fn has_canonical_duplicate_order(file: &FileIndex) -> bool {
    let mut last: HashMap<String, usize> = HashMap::new();
    for (at, element) in file.elements.iter().enumerate() {
        let Some(path) = &element.path else {
            continue;
        };
        let identity = format!(
            "{path}\u{1}{}\u{1}{}",
            element.kind,
            definition_ref_part(element)
        );
        if let Some(previous) = last.get(&identity) {
            if out_of_declaration_order(&file.elements[*previous], element) {
                return false;
            }
        }
        last.insert(identity, at);
    }
    true
}

fn out_of_declaration_order(before: &IndexElement, element: &IndexElement) -> bool {
    before.range.start > element.range.start
        || (before.range.start == element.range.start && before.range.end > element.range.end)
}

/// True when a shape-preserving update keeps the duplicate order canonical on both sides.
fn keeps_canonical_order(previous: &FileIndex, next: &FileIndex) -> bool {
    target_shape(previous) == target_shape(next)
        && has_canonical_duplicate_order(previous)
        && has_canonical_duplicate_order(next)
}

/// `referencesFor` order: file URI, then start (and end as a stable tiebreak).
fn compare_references(left: &IndexReference, right: &IndexReference) -> std::cmp::Ordering {
    left.file
        .cmp(&right.file)
        .then(left.range.start.cmp(&right.range.start))
        .then(left.range.end.cmp(&right.range.end))
}

/// The candidate list for navigation, or `None` when the copies do not agree.
fn copies_for(candidates: &[IndexElement], source_file: Option<&str>) -> Option<Vec<IndexElement>> {
    if candidates.len() == 1 {
        return Some(vec![candidates[0].clone()]);
    }
    if !copies_of_one_identity(candidates) {
        return None;
    }
    Some(ordered_copies(candidates, source_file))
}

/// The agreed copies, with the source file's own copy first.
fn ordered_copies(candidates: &[IndexElement], source_file: Option<&str>) -> Vec<IndexElement> {
    let local: Vec<&IndexElement> = candidates
        .iter()
        .filter(|candidate| Some(candidate.file.as_str()) == source_file)
        .collect();
    if local.len() > 1 {
        let mut ordered = sort_copies(&local);
        ordered.extend(sort_copies(
            &candidates
                .iter()
                .filter(|candidate| Some(candidate.file.as_str()) != source_file)
                .collect::<Vec<_>>(),
        ));
        return ordered;
    }
    if local.len() == 1 {
        let first = local[0];
        let mut ordered = vec![first.clone()];
        ordered.extend(sort_copies(
            &candidates
                .iter()
                .filter(|candidate| *candidate != first)
                .collect::<Vec<_>>(),
        ));
        return ordered;
    }
    sort_copies(&candidates.iter().collect::<Vec<_>>())
}

fn copies_of_one_identity(candidates: &[IndexElement]) -> bool {
    let first = &candidates[0];
    candidates.iter().all(|candidate| {
        candidate.kind == first.kind && candidate.definition_ref == first.definition_ref
    })
}

fn sort_copies(candidates: &[&IndexElement]) -> Vec<IndexElement> {
    let mut sorted: Vec<IndexElement> = candidates
        .iter()
        .map(|candidate| (*candidate).clone())
        .collect();
    sorted.sort_by(|left, right| {
        left.file
            .cmp(&right.file)
            .then(left.range.start.cmp(&right.range.start))
            .then(left.range.end.cmp(&right.range.end))
    });
    sorted
}

/// The element kind a path-bearing `DEST` names, or `None` when it is not checked.
fn expected_kind(dest: Option<&str>) -> Option<&'static str> {
    match dest {
        Some("ECUC-MODULE-CONFIGURATION-VALUES") => Some("module"),
        Some("ECUC-CONTAINER-VALUE") => Some("container"),
        _ => None,
    }
}

fn is_definition_user(
    reference: Option<&str>,
    path: &str,
    canonical: &HashMap<String, Option<String>>,
) -> bool {
    reference.is_some_and(|reference| {
        canonical
            .get(reference)
            .and_then(|candidate| candidate.as_deref())
            == Some(path)
    })
}

fn push_unique(values: &mut Vec<String>, value: String) {
    if !values.contains(&value) {
        values.push(value);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn file(uri: &str, elements: Vec<IndexElement>) -> FileIndex {
        FileIndex {
            uri: uri.to_string(),
            elements,
            ..FileIndex::default()
        }
    }

    fn element(file: &str, path: &str, kind: &str, start: u32) -> IndexElement {
        IndexElement {
            kind: kind.to_string(),
            path: Some(path.to_string()),
            source_path: None,
            short_name: None,
            definition_ref: None,
            definition_dest: None,
            uuid: None,
            value: None,
            syscond: None,
            effective_syscond: None,
            content_hash: None,
            file: file.to_string(),
            range: crate::ecuc::text::Range {
                start,
                end: start + 1,
            },
        }
    }

    #[test]
    fn copies_are_ordered_with_the_source_file_first() {
        let first = element("file:///a.arxml", "/P/M", "container", 1);
        let second = element("file:///b.arxml", "/P/M", "container", 1);
        let mut index = WorkspaceIndex::new();
        index.replace_all(vec![
            file("file:///a.arxml", vec![first.clone()]),
            file("file:///b.arxml", vec![second.clone()]),
        ]);
        let resolution = index.resolve_target("/P/M", None, Some("file:///b.arxml"));
        let ElementResolution::Found { element, copies } = resolution else {
            panic!("expected copies");
        };
        assert_eq!(element.file, "file:///b.arxml");
        assert_eq!(copies.len(), 2);
    }

    #[test]
    fn duplicate_identities_with_different_definitions_are_ambiguous() {
        let mut first = element("file:///a.arxml", "/P/M", "container", 1);
        first.definition_ref = Some("/D/A".to_string());
        let mut second = element("file:///b.arxml", "/P/M", "container", 1);
        second.definition_ref = Some("/D/B".to_string());
        let mut index = WorkspaceIndex::new();
        index.replace_all(vec![
            file("file:///a.arxml", vec![first]),
            file("file:///b.arxml", vec![second]),
        ]);
        assert_eq!(
            index.resolve_target("/P/M", None, None),
            ElementResolution::Refused {
                reason: ElementRefusal::Ambiguous,
                path: "/P/M".to_string(),
                element: None,
                actual_kind: None,
            }
        );
    }

    #[test]
    fn incremental_upsert_of_changed_content_matches_a_full_rebuild() {
        let original = file(
            "file:///a.arxml",
            vec![element("file:///a.arxml", "/P/M", "container", 1)],
        );
        let changed = file(
            "file:///a.arxml",
            vec![element("file:///a.arxml", "/P/N", "container", 2)],
        );

        let mut incremental = WorkspaceIndex::new();
        incremental.replace_all(vec![original.clone()]);
        assert!(incremental.element("/P/M").is_some());
        incremental.upsert(changed.clone());

        let mut rebuilt = WorkspaceIndex::new();
        rebuilt.replace_all(vec![changed]);

        assert_eq!(incremental.stats(), rebuilt.stats());
        assert_eq!(
            incremental.resolve_target("/P/M", None, None),
            rebuilt.resolve_target("/P/M", None, None)
        );
        assert_eq!(
            incremental.resolve_target("/P/N", None, None),
            rebuilt.resolve_target("/P/N", None, None)
        );
    }
}
