//! The ARXML/ECUC domain engine: parse, ids, rows, conditions and edit planning.
//!
//! No Node, N-API or VS Code dependency: the process wrapper in `arxml-engine` owns
//! I/O, and this crate owns every ECUC decision.

pub mod edit;
pub mod model;
pub mod node_id;
pub mod order;
pub mod projection;
pub mod rows;
pub mod scanner;
pub mod syscond;
pub mod text;
pub mod validate;

pub use model::{EcucDocumentModel, PathSuffixIndex, Range, SortMode};
pub use node_id::{build_node_index, NodeIndex};
pub use projection::project as project_index;
pub use rows::{build_rows, Row, RowOptions};
pub use scanner::scan_ecuc_values;
pub use text::SourceText;

/// Rollback switch: `false` always takes the whole-document rescan.
const LOCAL_REPARSE_ENABLED: bool = true;
/// A localized splice refuses size deltas above this many UTF-16 units.
const MAX_LOCAL_DELTA_UTF16: i64 = 4 * 1024 * 1024;

#[derive(Clone, Debug, PartialEq, Eq)]
enum LocalUnit {
    Container {
        range: Range,
        packages: Vec<String>,
        module: String,
        ancestors: Vec<String>,
    },
    Module {
        range: Range,
        packages: Vec<String>,
    },
    Package {
        range: Range,
    },
}

impl LocalUnit {
    fn range(&self) -> Range {
        match self {
            LocalUnit::Container { range, .. }
            | LocalUnit::Module { range, .. }
            | LocalUnit::Package { range } => *range,
        }
    }
}

/// One editable field that can be applied without a full re-parse.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum FieldKind {
    ShortName,
    DefinitionRef,
    /// A reference's target path (`VALUE-REF` / `TARGET-REF`).
    Target,
}

/// One open document: the retained text, its model, the id index and the last rows.
pub struct Document {
    text: SourceText,
    model: EcucDocumentModel,
    index: NodeIndex,
    suffix_index: PathSuffixIndex,
    options: RowOptions,
    rows: Vec<Row>,
    search_haystack: Option<crate::search::SearchHaystack>,
    /// A plain query answered by the existing matcher; build the haystack after
    /// that response is flushed so the cold query matches the baseline latency.
    search_haystack_pending: bool,
}

impl Document {
    pub fn new(text: String) -> Self {
        Self::with_options(text, RowOptions::default())
    }

    /// Opens one document with the row options the host is displaying.
    pub fn with_options(text: String, options: RowOptions) -> Self {
        let mut document = Self {
            text: SourceText::new(text),
            model: EcucDocumentModel::default(),
            index: NodeIndex::default(),
            suffix_index: PathSuffixIndex::default(),
            options,
            rows: Vec::new(),
            search_haystack: None,
            search_haystack_pending: false,
        };
        document.rescan();
        document
    }

    fn rescan(&mut self) {
        self.model = scanner::scan_ecuc_values(self.text.as_str().to_string());
        self.index = build_node_index(&self.model);
        self.suffix_index = PathSuffixIndex::build(&self.model.path_index);
        self.rows = build_rows(&self.model, &self.suffix_index, &self.options);
        self.search_haystack = None;
        self.search_haystack_pending = false;
    }

    pub fn text_len(&self) -> usize {
        self.text.len_utf16()
    }

    pub fn text(&self) -> &SourceText {
        &self.text
    }

    pub fn spans(&self) -> &model::SpanMap {
        &self.model.spans
    }

    pub fn model(&self) -> &EcucDocumentModel {
        &self.model
    }

    pub fn index(&self) -> &NodeIndex {
        &self.index
    }

    pub fn nodes(&self) -> usize {
        self.index.len()
    }

    pub fn is_ecuc(&self) -> bool {
        !self.model.modules.is_empty()
    }

    pub fn counts(&self) -> (usize, usize, usize) {
        let mut containers = 0usize;
        let mut parameters = 0usize;
        let mut stack: Vec<&model::ContainerNode> = self
            .model
            .modules
            .iter()
            .flat_map(|m| m.containers.iter())
            .collect();
        while let Some(container) = stack.pop() {
            containers += 1;
            parameters += container.parameters.len();
            stack.extend(container.containers.iter());
        }
        (self.model.modules.len(), containers, parameters)
    }

    /// Sets the rows' options and rebuilds the cached row store.
    pub fn set_options(&mut self, options: RowOptions) {
        self.options = options;
        self.rows = build_rows(&self.model, &self.suffix_index, &self.options);
        self.search_haystack = None;
        self.search_haystack_pending = false;
    }

    /// Searches the current rows, using the warmed haystack when available.
    pub fn search(
        &mut self,
        query: &str,
        options: &crate::search::SearchOptions,
    ) -> Result<crate::search::SearchResult, crate::search::SearchError> {
        if self.search_haystack.is_none() && crate::search::is_plain_query(query, options) {
            self.search_haystack_pending = true;
            return crate::search::search_rows(&self.rows, query, options);
        }
        crate::search::search_document(&self.rows, &mut self.search_haystack, query, options)
    }

    /// Builds a pending haystack after the cold response has been written.
    pub fn warm_search_haystack(&mut self) {
        if !std::mem::take(&mut self.search_haystack_pending) {
            return;
        }
        if self.search_haystack.is_none() && !self.rows.is_empty() {
            self.search_haystack = Some(crate::search::SearchHaystack::build(&self.rows));
        }
    }

    pub fn rows(&self) -> &[Row] {
        &self.rows
    }

    /// Applies one text change, rescans, and returns the row replacement it caused.
    pub fn apply_change(&mut self, start: usize, end: usize, new_text: &str) -> Patch {
        self.apply_changes(&[(start, end, new_text.to_string())])
    }

    /// Applies a batch of changes (already ordered descending by start).
    pub fn apply_changes(&mut self, changes: &[(usize, usize, String)]) -> Patch {
        self.search_haystack = None;
        self.search_haystack_pending = false;
        if let [change] = changes {
            if let Some(patch) = self.apply_value_edit(change.0, change.1, &change.2) {
                return patch;
            }
            if let Some(patch) = self.apply_field_edit(change.0, change.1, &change.2) {
                return patch;
            }
        }
        let mut text = self.text.as_str().to_string();
        for (start, end, new_text) in changes {
            let start_byte = self.text.byte_at_utf16(*start);
            let end_byte = self.text.byte_at_utf16(*end);
            let mut next = String::with_capacity(text.len() + new_text.len());
            next.push_str(&text[..start_byte]);
            next.push_str(new_text);
            next.push_str(&text[end_byte.min(text.len())..]);
            text = next;
        }
        let next = SourceText::new(text);
        match self.try_local_reparse(changes, &next) {
            Ok(patch) => {
                self.text = next;
                patch
            }
            Err(reason) => {
                self.text = next;
                let previous = std::mem::take(&mut self.rows);
                self.rescan();
                diff_rows_full(&previous, &self.rows, Some(reason.as_str()))
            }
        }
    }

    /// Localized structural reparse: maps the edit to the smallest enclosing
    /// container/module/package, reparses only that element, splices it into the
    /// nested model, index and rows, and returns the row replacement.
    fn try_local_reparse(
        &mut self,
        changes: &[(usize, usize, String)],
        next: &SourceText,
    ) -> Result<Patch, String> {
        if !LOCAL_REPARSE_ENABLED {
            return Err("disabled".to_string());
        }
        if changes.is_empty() {
            return Err("empty-edit".to_string());
        }
        let old_len = self.text.len_utf16();
        let mut total_delta: i64 = 0;
        for (start, end, new_text) in changes {
            if start > end || *end > old_len {
                return Err("invalid-change".to_string());
            }
            total_delta += text::utf16_len(new_text) as i64 - (*end - *start) as i64;
        }
        if total_delta.abs() > MAX_LOCAL_DELTA_UTF16 {
            return Err("size-delta".to_string());
        }
        if next.len_utf16() as i64 != old_len as i64 + total_delta {
            return Err("invalid-change".to_string());
        }

        let mut selected: Option<LocalUnit> = None;
        for (start, end, _) in changes {
            let unit = self.unit_for_span(*start, *end)?;
            match &selected {
                Some(previous) if previous != &unit => {
                    return Err("cross-node".to_string());
                }
                Some(_) => {}
                None => selected = Some(unit),
            }
        }
        let unit = selected.expect("non-empty changes selected a unit");
        let old_range = unit.range();
        let base = old_range.start as usize;
        let new_end_i = old_range.end as i64 + total_delta;
        if new_end_i < base as i64 || new_end_i as usize > next.len_utf16() {
            return Err("size-delta".to_string());
        }
        let expected = Range {
            start: base as u32,
            end: new_end_i as u32,
        };
        let slice = next.slice_utf16(base, new_end_i as usize).to_string();
        let mut row_scope: Option<(usize, usize, usize)> = None;

        match unit {
            LocalUnit::Container {
                range,
                packages,
                module,
                ancestors,
            } => {
                let (module_index, container_indices) =
                    Self::container_path(&self.model.modules, range)
                        .ok_or_else(|| "missing-unit".to_string())?;
                row_scope = self
                    .index
                    .id_of(self.model.modules[module_index].range)
                    .and_then(|id| self.module_row_block(id))
                    .map(|(start, end)| (module_index, start, end));
                let (mut fragment, mut container) =
                    scanner::scan_local_container(slice, &packages, &module, &ancestors)
                        .ok_or_else(|| "malformed-fragment".to_string())?;
                fragment.shift(0, base as i32);
                model::shift_container_tree(&mut container, 0, base as i32);
                if container.range != expected {
                    return Err("malformed-fragment".to_string());
                }
                self.model.shift(range.end, total_delta as i32);
                self.model
                    .path_index
                    .splice_range(range, fragment.path_index.entries().to_vec());
                self.model.spans.remove_range(range);
                self.model.spans.append(&fragment.spans);
                replace_container_at(
                    &mut self.model.modules[module_index],
                    &container_indices,
                    container,
                );
            }
            LocalUnit::Module { range, packages } => {
                let mut fragment = scanner::scan_local_module(slice, &packages)
                    .ok_or_else(|| "malformed-fragment".to_string())?;
                fragment.shift(0, base as i32);
                let position = self
                    .model
                    .modules
                    .iter()
                    .position(|module| module.range == range)
                    .ok_or_else(|| "missing-unit".to_string())?;
                row_scope = self
                    .index
                    .id_of(range)
                    .and_then(|id| self.module_row_block(id))
                    .map(|(start, end)| (position, start, end));
                if fragment.modules.len() != 1 || fragment.modules[0].range != expected {
                    return Err("malformed-fragment".to_string());
                }
                self.model.shift(range.end, total_delta as i32);
                self.model.modules[position] = fragment.modules.remove(0);
                self.model
                    .path_index
                    .splice_range(range, fragment.path_index.entries().to_vec());
                self.model.spans.remove_range(range);
                self.model.spans.append(&fragment.spans);
            }
            LocalUnit::Package { range } => {
                let mut fragment = scanner::scan_local_package(slice)
                    .ok_or_else(|| "malformed-fragment".to_string())?;
                fragment.shift(0, base as i32);
                if !fragment
                    .path_index
                    .entries()
                    .iter()
                    .any(|(_, entry)| *entry == expected)
                {
                    return Err("malformed-fragment".to_string());
                }
                self.model.shift(range.end, total_delta as i32);
                splice_package_modules(
                    &mut self.model.modules,
                    range,
                    expected.end,
                    fragment.modules,
                );
                splice_package_entries(
                    &mut self.model.packages,
                    range,
                    expected.end,
                    fragment.packages,
                );
                self.model
                    .path_index
                    .splice_range(range, fragment.path_index.entries().to_vec());
                self.model.spans.remove_range(range);
                self.model.spans.append(&fragment.spans);
            }
        }

        self.suffix_index = PathSuffixIndex::build(&self.model.path_index);
        self.index = build_node_index(&self.model);
        if let Some((module_index, start, end)) = row_scope {
            if let Some(new_rows) = rows::build_rows_for_module(
                &self.model,
                &self.suffix_index,
                &self.options,
                &self.index,
                module_index,
            ) {
                let keeps_block = !new_rows.is_empty()
                    && start < self.rows.len()
                    && end <= self.rows.len()
                    && new_rows[0].id == self.rows[start].id
                    && new_rows[0].posinset == self.rows[start].posinset
                    && new_rows[0].setsize == self.rows[start].setsize;
                if keeps_block {
                    let patch = diff_rows_at(&self.rows[start..end], &new_rows, start);
                    self.rows.splice(start..end, new_rows);
                    return Ok(patch);
                }
            }
        }
        let previous = std::mem::take(&mut self.rows);
        self.rows = build_rows(&self.model, &self.suffix_index, &self.options);
        Ok(diff_rows(&previous, &self.rows))
    }

    /// Finds one module's contiguous row block by its stable module id.
    fn module_row_block(&self, module_id: &str) -> Option<(usize, usize)> {
        let position = self
            .rows
            .iter()
            .position(|row| row.kind == "module" && row.id == module_id)?;
        let end = position + 1 + self.rows[position].subtree_size as usize;
        (end <= self.rows.len()).then_some((position, end))
    }

    fn unit_for_span(&self, start: usize, end: usize) -> Result<LocalUnit, String> {
        let container_start = deepest_container_at(&self.model.modules, start);
        let container_end = deepest_container_at(&self.model.modules, end);
        if container_start != container_end {
            return Err("slot-boundary".to_string());
        }
        if let Some(owner) = container_start {
            let containing = deepest_container_span(&self.model.modules, start, end);
            if containing != Some(owner) {
                return Err("slot-boundary".to_string());
            }
            return self
                .container_unit(owner)
                .ok_or_else(|| "missing-unit".to_string());
        }
        let module_start = module_at(&self.model.modules, start);
        let module_end = module_at(&self.model.modules, end);
        if module_start != module_end {
            return Err("slot-boundary".to_string());
        }
        if let Some(index) = module_start {
            let range = self.model.modules[index].range;
            if !((range.start as usize) < start && end < (range.end as usize)) {
                return Err("slot-boundary".to_string());
            }
            return Ok(LocalUnit::Module {
                range,
                packages: package_chain_for(&self.model, range),
            });
        }
        let package_start = deepest_package_at(&self.model, start);
        let package_end = deepest_package_at(&self.model, end);
        if package_start != package_end {
            return Err("slot-boundary".to_string());
        }
        if let Some(range) = package_start {
            let containing = deepest_package_span(&self.model, start, end);
            if containing != Some(range) {
                return Err("slot-boundary".to_string());
            }
            return Ok(LocalUnit::Package { range });
        }
        Err("outside-node".to_string())
    }

    fn container_unit(&self, range: Range) -> Option<LocalUnit> {
        for module in &self.model.modules {
            let mut ancestors = Vec::new();
            if container_ancestors(&module.containers, range, &mut ancestors) {
                return Some(LocalUnit::Container {
                    range,
                    packages: package_chain_for(&self.model, module.range),
                    module: module.short_name.clone(),
                    ancestors,
                });
            }
        }
        None
    }

    fn container_path(modules: &[model::ModuleNode], range: Range) -> Option<(usize, Vec<usize>)> {
        fn find(containers: &[model::ContainerNode], range: Range, path: &mut Vec<usize>) -> bool {
            for (index, container) in containers.iter().enumerate() {
                if container.range == range {
                    path.push(index);
                    return true;
                }
                path.push(index);
                if find(&container.containers, range, path) {
                    return true;
                }
                path.pop();
            }
            false
        }
        for (module_index, module) in modules.iter().enumerate() {
            let mut path = Vec::new();
            if find(&module.containers, range, &mut path) {
                return Some((module_index, path));
            }
        }
        None
    }

    fn apply_value_edit(&mut self, start: usize, end: usize, new_text: &str) -> Option<Patch> {
        let (range, node_id, definition_dest, numeric) = self.value_target(start, end)?;
        let delta = text::utf16_len(new_text) as i32 - (end - start) as i32;
        let start_byte = self.text.byte_at_utf16(start);
        let end_byte = self.text.byte_at_utf16(end);
        let mut text = String::with_capacity(self.text.as_str().len() + new_text.len());
        text.push_str(&self.text.as_str()[..start_byte]);
        text.push_str(new_text);
        text.push_str(&self.text.as_str()[end_byte..]);
        self.text = SourceText::new(text);
        self.model.shift(end as u32, delta);
        self.index.shift(end as u32, delta);
        let position = self.rows.iter().position(|row| row.id == node_id)?;
        let value_end = (range.end as i64 + delta as i64) as usize;
        let value = text::decode_xml(self.text.slice_utf16(range.start as usize, value_end))
            .trim()
            .to_string();
        self.set_display_value(&node_id, &value, delta);
        rows::refresh_value_row(
            &mut self.rows[position],
            definition_dest.as_deref(),
            numeric,
            &value,
        );
        Some(Patch {
            at: position,
            remove: 1,
            rows: vec![self.rows[position].clone()],
            structural: false,
            reparse: Reparse::Local,
            reparse_reason: None,
        })
    }

    /// Applies a short-name, definition-ref or reference-target edit without re-parsing XML.
    fn apply_field_edit(&mut self, start: usize, end: usize, new_text: &str) -> Option<Patch> {
        let (node_id, field, field_range) = self.field_target(start, end)?;
        let delta = text::utf16_len(new_text) as i32 - (end - start) as i32;
        let start_byte = self.text.byte_at_utf16(start);
        let end_byte = self.text.byte_at_utf16(end);
        let mut text = String::with_capacity(self.text.as_str().len() + new_text.len());
        text.push_str(&self.text.as_str()[..start_byte]);
        text.push_str(new_text);
        text.push_str(&self.text.as_str()[end_byte..]);
        self.text = SourceText::new(text);
        self.model.shift(end as u32, delta);
        self.index.shift(end as u32, delta);
        let field_end =
            (field_range.end as i64 + delta as i64).max(field_range.start as i64) as usize;
        let value = text::decode_xml(self.text.slice_utf16(field_range.start as usize, field_end))
            .trim()
            .to_string();
        let node_range = self.index.get(&node_id)?.range;
        if !set_field_in(&mut self.model.modules, node_range, field, &value, delta) {
            return None;
        }
        if field == FieldKind::DefinitionRef {
            // A definition edit never moves rows. A parameter/reference id carries the
            // definition tail, so rebuild the id index; containers keep their path id.
            self.index = build_node_index(&self.model);
            let new_id = self.index.id_of(node_range)?.to_string();
            let position = self.rows.iter().position(|row| row.id == node_id)?;
            let row = &mut self.rows[position];
            row.id = new_id;
            row.label = model::last_short_name(&value).to_string();
            row.definition_ref = value.clone();
            let row = row.clone();
            return Some(Patch {
                at: position,
                remove: 1,
                rows: vec![row],
                structural: false,
                reparse: Reparse::Local,
                reparse_reason: None,
            });
        }
        if field == FieldKind::ShortName {
            if let Some(patch) = self.apply_short_name_edit(&node_id, node_range, &value) {
                return Some(patch);
            }
        }
        let previous = std::mem::take(&mut self.rows);
        self.index = build_node_index(&self.model);
        self.rows = build_rows(&self.model, &self.suffix_index, &self.options);
        Some(diff_rows(&previous, &self.rows))
    }

    /// Applies a SHORT-NAME edit to the id index and the rows in place.
    ///
    /// A rename changes only the node's `identity` in the `(definitionRef, identity)`
    /// sort key, so rows keep their order unless a sibling shares the definition ref;
    /// a shared short name would move the sibling id ordinals, and a missing path or
    /// an inconsistent row block leaves nothing safe to patch. All of those return
    /// `None` so the caller takes the full rebuild.
    fn apply_short_name_edit(
        &mut self,
        node_id: &str,
        node_range: Range,
        new_name: &str,
    ) -> Option<Patch> {
        let entry = self.index.get(node_id)?;
        let kind = entry.kind;
        let old_path = entry.path.clone()?;
        let old_name = old_path.rsplit('/').next()?;
        if old_name == new_name {
            return Some(Patch {
                at: self.rows.len(),
                remove: 0,
                rows: Vec::new(),
                structural: false,
                reparse: Reparse::Local,
                reparse_reason: None,
            });
        }
        // A sibling with the old name would shift its ordinal when this one leaves the
        // group; the rename target itself is 0 only while its name stays unique.
        let ordinal = node_id.rsplit_once('#')?.1.parse::<u32>().ok()?;
        if ordinal != 0 || rename_is_unsafe(&self.model, node_range, kind, old_name, new_name) {
            return None;
        }
        let new_path = format!("{}/{new_name}", &old_path[..old_path.rfind('/')?]);
        let new_id = match kind {
            node_id::NodeKind::Module => {
                let definition_ref = self
                    .model
                    .modules
                    .iter()
                    .find(|module| module.range == node_range)?
                    .definition_ref
                    .clone();
                format!("module:{definition_ref}|{new_name}#{ordinal}")
            }
            node_id::NodeKind::Container => {
                format!("container:{}#{ordinal}", new_path.strip_prefix('/')?)
            }
            _ => return None,
        };
        let expected_kind = match kind {
            node_id::NodeKind::Module => "module",
            node_id::NodeKind::Container => "container",
            _ => return None,
        };
        let prefix = format!("container:{}", old_path.strip_prefix('/')?);
        let new_prefix = format!("container:{}", new_path.strip_prefix('/')?);

        let position = self.rows.iter().position(|row| row.id == node_id)?;
        let block_end = position + 1 + self.rows[position].subtree_size as usize;
        if block_end > self.rows.len() || self.rows[position].kind != expected_kind {
            return None;
        }
        let block = &self.rows[position..block_end];
        for row in block {
            // The node's own parent sits outside the subtree and keeps its id.
            let id_ok = row.id == node_id || row.id.starts_with(&prefix);
            let parent_ok = row.id == node_id
                || row
                    .parent_id
                    .as_deref()
                    .is_none_or(|parent| parent == node_id || parent.starts_with(&prefix));
            if !id_ok || !parent_ok {
                return None;
            }
        }

        if !self
            .index
            .rename_subtree(node_id, Some(&old_path), &new_id, Some(&new_path))
        {
            return None;
        }
        for row in &mut self.rows[position..block_end] {
            if row.id == node_id {
                row.id = new_id.clone();
            } else if let Some(rest) = row.id.strip_prefix(&prefix) {
                row.id = format!("{new_prefix}{rest}");
            }
            if let Some(parent) = row.parent_id.take() {
                row.parent_id = Some(if parent == node_id {
                    new_id.clone()
                } else if let Some(rest) = parent.strip_prefix(&prefix) {
                    format!("{new_prefix}{rest}")
                } else {
                    parent
                });
            }
        }
        rows::refresh_short_name(&mut self.rows[position], new_name);
        Some(Patch {
            at: position,
            remove: block_end - position,
            rows: self.rows[position..block_end].to_vec(),
            structural: false,
            reparse: Reparse::Local,
            reparse_reason: None,
        })
    }

    /// The node and field range for a change inside a short name, definition ref or target.
    fn field_target(&self, start: usize, end: usize) -> Option<(String, FieldKind, Range)> {
        let covered = |range: &Option<Range>| match range {
            Some(range) => start >= range.start as usize && end <= range.end as usize,
            None => false,
        };
        for module in &self.model.modules {
            if let Some(found) = match_field(
                &[
                    (FieldKind::ShortName, module.short_name_range),
                    (FieldKind::DefinitionRef, module.definition_ref_range),
                ],
                &covered,
                self.index.id_of(module.range),
            ) {
                return Some(found);
            }
            if let Some(found) = find_field(&module.containers, &covered, &self.index) {
                return Some(found);
            }
        }
        None
    }

    /// The value range, node id, DEST and numeric flag for a change inside a value text.
    fn value_target(
        &self,
        start: usize,
        end: usize,
    ) -> Option<(Range, String, Option<String>, bool)> {
        let covered = |range: &Option<Range>| match range {
            Some(range) => start >= range.start as usize && end <= range.end as usize,
            None => false,
        };
        for module in &self.model.modules {
            if let Some(found) = find_value(&module.containers, &covered, &self.index) {
                return Some(found);
            }
        }
        None
    }

    fn set_display_value(&mut self, node_id: &str, value: &str, delta: i32) {
        let Some(range) = self.index.get(node_id).map(|entry| entry.range) else {
            return;
        };
        set_value_in(&mut self.model.modules, range, value, delta);
    }

    /// Replaces the whole text (recovery path).
    pub fn resync(&mut self, text: String) {
        self.text = SourceText::new(text);
        self.rescan();
    }
}

fn deepest_container_at(modules: &[model::ModuleNode], point: usize) -> Option<Range> {
    fn find(containers: &[model::ContainerNode], point: usize) -> Option<Range> {
        for container in containers {
            if (container.range.start as usize) < point && point < (container.range.end as usize) {
                return find(&container.containers, point).or(Some(container.range));
            }
        }
        None
    }
    modules
        .iter()
        .find_map(|module| find(&module.containers, point))
}

fn deepest_container_span(
    modules: &[model::ModuleNode],
    start: usize,
    end: usize,
) -> Option<Range> {
    fn find(containers: &[model::ContainerNode], start: usize, end: usize) -> Option<Range> {
        for container in containers {
            if (container.range.start as usize) < start && end < (container.range.end as usize) {
                return find(&container.containers, start, end).or(Some(container.range));
            }
        }
        None
    }
    modules
        .iter()
        .find_map(|module| find(&module.containers, start, end))
}

fn module_at(modules: &[model::ModuleNode], point: usize) -> Option<usize> {
    modules.iter().position(|module| {
        (module.range.start as usize) < point && point < (module.range.end as usize)
    })
}

fn deepest_package_at(model: &EcucDocumentModel, point: usize) -> Option<Range> {
    model
        .packages
        .iter()
        .filter(|entry| (entry.range.start as usize) < point && point < (entry.range.end as usize))
        .min_by_key(|entry| entry.range.end - entry.range.start)
        .map(|entry| entry.range)
}

fn deepest_package_span(model: &EcucDocumentModel, start: usize, end: usize) -> Option<Range> {
    model
        .packages
        .iter()
        .filter(|entry| (entry.range.start as usize) < start && end < (entry.range.end as usize))
        .min_by_key(|entry| entry.range.end - entry.range.start)
        .map(|entry| entry.range)
}

fn package_chain_for(model: &EcucDocumentModel, module_range: Range) -> Vec<String> {
    model
        .packages
        .iter()
        .filter(|entry| {
            entry.range.start <= module_range.start && module_range.end <= entry.range.end
        })
        .max_by_key(|entry| entry.path.len())
        .map(|entry| entry.path.clone())
        .unwrap_or_default()
}

fn container_ancestors(
    containers: &[model::ContainerNode],
    target: Range,
    ancestors: &mut Vec<String>,
) -> bool {
    for container in containers {
        if container.range == target {
            return true;
        }
        ancestors.push(container.short_name.clone());
        if container_ancestors(&container.containers, target, ancestors) {
            return true;
        }
        ancestors.pop();
    }
    false
}

fn replace_container_at(
    module: &mut model::ModuleNode,
    indices: &[usize],
    replacement: model::ContainerNode,
) {
    let (last, parents) = indices.split_last().expect("a container path is non-empty");
    let mut containers = &mut module.containers;
    for index in parents {
        containers = &mut containers[*index].containers;
    }
    containers[*last] = replacement;
}

fn splice_package_modules(
    modules: &mut Vec<model::ModuleNode>,
    old: Range,
    new_end: u32,
    new_modules: Vec<model::ModuleNode>,
) {
    let mut kept = Vec::with_capacity(modules.len());
    let mut insert_at = None;
    for module in modules.drain(..) {
        let contained = module.range.start >= old.start && module.range.end <= old.end;
        if contained {
            insert_at.get_or_insert(kept.len());
            continue;
        }
        if insert_at.is_none() && module.range.start >= new_end {
            insert_at = Some(kept.len());
        }
        kept.push(module);
    }
    let at = insert_at.unwrap_or(kept.len());
    kept.splice(at..at, new_modules);
    *modules = kept;
}

fn splice_package_entries(
    packages: &mut Vec<model::PackageEntry>,
    old: Range,
    new_end: u32,
    new_packages: Vec<model::PackageEntry>,
) {
    let mut kept = Vec::with_capacity(packages.len());
    let mut insert_at = None;
    for entry in packages.drain(..) {
        let contained = entry.range.start >= old.start && entry.range.end <= old.end;
        if contained {
            insert_at.get_or_insert(kept.len());
            continue;
        }
        if insert_at.is_none() && entry.range.start >= new_end {
            insert_at = Some(kept.len());
        }
        kept.push(entry);
    }
    let at = insert_at.unwrap_or(kept.len());
    kept.splice(at..at, new_packages);
    *packages = kept;
}

/// How the newest rows were produced: `local` reuses the prior parse or splices
/// one reparsed subtree; `full` is the whole-document rescan fallback.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Reparse {
    Local,
    Full,
}

/// One contiguous replacement in display order.
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Patch {
    pub at: usize,
    pub remove: usize,
    pub rows: Vec<Row>,
    /// True when rows shifted; a false patch can be applied in place by the page.
    pub structural: bool,
    pub reparse: Reparse,
    /// Why the full path ran; recorded once per document in the host boot log.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reparse_reason: Option<String>,
}

/// The prefix/suffix comparison that turns two row stores into one replacement.
fn diff_rows_inner(previous: &[Row], next: &[Row]) -> Patch {
    let common = previous.len().min(next.len());
    let mut prefix = 0;
    while prefix < common && same_identity(&previous[prefix], &next[prefix]) {
        prefix += 1;
    }
    let mut suffix = 0;
    while suffix < common - prefix
        && same_identity(
            &previous[previous.len() - 1 - suffix],
            &next[next.len() - 1 - suffix],
        )
    {
        suffix += 1;
    }
    let remove = previous.len() - prefix - suffix;
    let inserted: Vec<Row> = next[prefix..next.len() - suffix].to_vec();
    Patch {
        at: prefix,
        remove,
        rows: inserted,
        structural: previous.len() != next.len(),
        reparse: Reparse::Full,
        reparse_reason: None,
    }
}

fn diff_rows(previous: &[Row], next: &[Row]) -> Patch {
    let mut patch = diff_rows_inner(previous, next);
    patch.reparse = Reparse::Local;
    patch
}

fn diff_rows_at(previous: &[Row], next: &[Row], base_at: usize) -> Patch {
    let mut patch = diff_rows_inner(previous, next);
    patch.at += base_at;
    patch.reparse = Reparse::Local;
    patch
}

fn diff_rows_full(previous: &[Row], next: &[Row], reason: Option<&str>) -> Patch {
    let mut patch = diff_rows_inner(previous, next);
    patch.reparse = Reparse::Full;
    patch.reparse_reason = reason.map(str::to_string);
    patch
}

fn same_identity(left: &Row, right: &Row) -> bool {
    left.id == right.id
        && left.kind == right.kind
        && left.level == right.level
        && left.parent_id == right.parent_id
        && left.posinset == right.posinset
        && left.setsize == right.setsize
        && left.label == right.label
        && left.value == right.value
        && left.target == right.target
        && left.subtree_size == right.subtree_size
        && left.has_children == right.has_children
        && left.disabled == right.disabled
}

fn match_field(
    candidates: &[(FieldKind, Option<Range>)],
    covered: &impl Fn(&Option<Range>) -> bool,
    id: Option<&str>,
) -> Option<(String, FieldKind, Range)> {
    for (field, range) in candidates {
        if covered(range) {
            return Some((id?.to_string(), *field, (*range)?));
        }
    }
    None
}

fn find_field(
    containers: &[model::ContainerNode],
    covered: &impl Fn(&Option<Range>) -> bool,
    index: &NodeIndex,
) -> Option<(String, FieldKind, Range)> {
    for container in containers {
        if let Some(found) = match_field(
            &[
                (FieldKind::ShortName, container.short_name_range),
                (FieldKind::DefinitionRef, container.definition_ref_range),
            ],
            covered,
            index.id_of(container.range),
        ) {
            return Some(found);
        }
        for parameter in &container.parameters {
            if let Some(found) = match_field(
                &[(FieldKind::DefinitionRef, parameter.definition_ref_range)],
                covered,
                index.id_of(parameter.range),
            ) {
                return Some(found);
            }
        }
        for reference in &container.references {
            if let Some(found) = match_field(
                &[
                    (FieldKind::DefinitionRef, reference.definition_ref_range),
                    (FieldKind::Target, reference.target_range),
                ],
                covered,
                index.id_of(reference.range),
            ) {
                return Some(found);
            }
        }
        if let Some(found) = find_field(&container.containers, covered, index) {
            return Some(found);
        }
    }
    None
}

/// True when a SHORT-NAME rename could move a sibling id ordinal or the sort order:
/// a sibling shares the old or new name, or the definition ref that anchors the
/// `(definitionRef, identity)` sort key. `true` is the safe answer for a node the
/// model cannot place.
fn rename_is_unsafe(
    model: &EcucDocumentModel,
    node_range: Range,
    kind: node_id::NodeKind,
    old_name: &str,
    new_name: &str,
) -> bool {
    if kind == node_id::NodeKind::Module {
        let Some(target) = model
            .modules
            .iter()
            .find(|module| module.range == node_range)
        else {
            return true;
        };
        return model.modules.iter().any(|module| {
            module.range != node_range
                && (module.short_name == old_name
                    || module.short_name == new_name
                    || module.definition_ref == target.definition_ref)
        });
    }
    model
        .modules
        .iter()
        .find_map(|module| {
            containers_rename_is_unsafe(&module.containers, node_range, old_name, new_name)
        })
        .unwrap_or(true)
}

fn containers_rename_is_unsafe(
    containers: &[model::ContainerNode],
    node_range: Range,
    old_name: &str,
    new_name: &str,
) -> Option<bool> {
    if let Some(target) = containers
        .iter()
        .find(|container| container.range == node_range)
    {
        return Some(containers.iter().any(|sibling| {
            sibling.range != node_range
                && (sibling.short_name == old_name
                    || sibling.short_name == new_name
                    || sibling.definition_ref == target.definition_ref)
        }));
    }
    containers.iter().find_map(|container| {
        containers_rename_is_unsafe(&container.containers, node_range, old_name, new_name)
    })
}

fn set_field_in(
    modules: &mut [model::ModuleNode],
    node_range: Range,
    field: FieldKind,
    value: &str,
    delta: i32,
) -> bool {
    for module in modules.iter_mut() {
        if module.range == node_range {
            let depth = rename_depth(&module.containers);
            apply_field(
                &mut module.short_name,
                &mut module.short_name_range,
                &mut module.definition_ref,
                &mut module.definition_ref_range,
                field,
                value,
                delta,
            );
            if field == FieldKind::ShortName {
                if let Some(depth) = depth {
                    rename_descendant_paths(&mut module.containers, depth, value);
                }
            }
            return true;
        }
        if set_field_in_containers(&mut module.containers, node_range, field, value, delta) {
            return true;
        }
    }
    false
}

/// The `container_path` index holding the module's own short name, taken from its
/// first container: a top-level container's path is the package chain plus the module.
fn rename_depth(containers: &[model::ContainerNode]) -> Option<usize> {
    let first = containers.first()?;
    (!first.container_path.is_empty()).then(|| first.container_path.len() - 1)
}

/// Moves the renamed ancestor's segment in every descendant's container path, so an
/// id rebuilt from the model matches the ids the rename patched in place.
fn rename_descendant_paths(containers: &mut [model::ContainerNode], depth: usize, new_name: &str) {
    for container in containers.iter_mut() {
        if let Some(segment) = container.container_path.get_mut(depth) {
            *segment = new_name.to_string();
        }
        rename_descendant_paths(&mut container.containers, depth, new_name);
    }
}

fn set_field_in_containers(
    containers: &mut [model::ContainerNode],
    node_range: Range,
    field: FieldKind,
    value: &str,
    delta: i32,
) -> bool {
    for container in containers.iter_mut() {
        if container.range == node_range {
            let depth = container.container_path.len();
            apply_field(
                &mut container.short_name,
                &mut container.short_name_range,
                &mut container.definition_ref,
                &mut container.definition_ref_range,
                field,
                value,
                delta,
            );
            if field == FieldKind::ShortName {
                rename_descendant_paths(&mut container.containers, depth, value);
            }
            return true;
        }
        for parameter in container.parameters.iter_mut() {
            if parameter.range == node_range {
                parameter.definition_ref = value.to_string();
                parameter.name = model::last_short_name(value).to_string();
                extend_range(&mut parameter.definition_ref_range, delta);
                return true;
            }
        }
        for reference in container.references.iter_mut() {
            if reference.range == node_range {
                match field {
                    FieldKind::DefinitionRef => {
                        reference.definition_ref = value.to_string();
                        reference.name = model::last_short_name(value).to_string();
                        extend_range(&mut reference.definition_ref_range, delta);
                    }
                    FieldKind::Target => {
                        reference.target_raw_path = Some(value.to_string());
                        reference.target_path = Some(model::structify(value));
                        extend_range(&mut reference.target_range, delta);
                    }
                    FieldKind::ShortName => {}
                }
                return true;
            }
        }
        if set_field_in_containers(&mut container.containers, node_range, field, value, delta) {
            return true;
        }
    }
    false
}

fn apply_field(
    short_name: &mut String,
    short_name_range: &mut Option<Range>,
    definition_ref: &mut String,
    definition_ref_range: &mut Option<Range>,
    field: FieldKind,
    value: &str,
    delta: i32,
) {
    match field {
        FieldKind::ShortName => {
            *short_name = value.to_string();
            extend_range(short_name_range, delta);
        }
        FieldKind::DefinitionRef => {
            *definition_ref = value.to_string();
            extend_range(definition_ref_range, delta);
        }
        FieldKind::Target => {}
    }
}

fn extend_range(range: &mut Option<Range>, delta: i32) {
    if let Some(range) = range.as_mut() {
        range.end = (range.end as i64 + delta as i64).max(range.start as i64) as u32;
    }
}

fn find_value(
    containers: &[model::ContainerNode],
    covered: &impl Fn(&Option<Range>) -> bool,
    index: &NodeIndex,
) -> Option<(Range, String, Option<String>, bool)> {
    for container in containers {
        for parameter in &container.parameters {
            if !covered(&parameter.value_range) {
                continue;
            }
            if let (Some(value_range), Some(id)) =
                (parameter.value_range, index.id_of(parameter.range))
            {
                return Some((
                    value_range,
                    id.to_string(),
                    parameter.definition_dest.clone(),
                    parameter.numeric,
                ));
            }
        }
        if let Some(found) = find_value(&container.containers, covered, index) {
            return Some(found);
        }
    }
    None
}

fn set_value_in(modules: &mut [model::ModuleNode], range: Range, value: &str, delta: i32) -> bool {
    modules
        .iter_mut()
        .any(|module| set_value_in_containers(&mut module.containers, range, value, delta))
}

fn set_value_in_containers(
    containers: &mut [model::ContainerNode],
    range: Range,
    value: &str,
    delta: i32,
) -> bool {
    for container in containers.iter_mut() {
        for parameter in container.parameters.iter_mut() {
            if parameter.range == range {
                parameter.display_value = Some(value.to_string());
                // The value span ends exactly at the edit point, which `shift_range`
                // deliberately leaves alone; this node is the one that changed.
                if let Some(value_range) = parameter.value_range.as_mut() {
                    value_range.end = (value_range.end as i64 + delta as i64).max(0) as u32;
                }
                return true;
            }
        }
        if set_value_in_containers(&mut container.containers, range, value, delta) {
            return true;
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    const DOC: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<AUTOSAR xmlns="http://autosar.org/schema/r4.0" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="http://autosar.org/schema/r4.0 AUTOSAR_00048.xsd">
  <AR-PACKAGES>
    <AR-PACKAGE>
      <SHORT-NAME>Pkg</SHORT-NAME>
      <ELEMENTS>
        <ECUC-MODULE-CONFIGURATION-VALUES>
          <SHORT-NAME>Mod</SHORT-NAME>
          <DEFINITION-REF DEST="ECUC-MODULE-DEF">/Pkg/Mod</DEFINITION-REF>
          <CONTAINERS>
            <ECUC-CONTAINER-VALUE>
              <SHORT-NAME>Cont</SHORT-NAME>
              <DEFINITION-REF DEST="ECUC-PARAM-CONF-CONTAINER-DEF">/Pkg/Mod/Cont</DEFINITION-REF>
              <PARAMETER-VALUES>
                <ECUC-NUMERICAL-PARAM-VALUE>
                  <DEFINITION-REF DEST="ECUC-INTEGER-PARAM-DEF">/Pkg/Mod/Cont/P</DEFINITION-REF>
                  <VALUE>1</VALUE>
                </ECUC-NUMERICAL-PARAM-VALUE>
              </PARAMETER-VALUES>
            </ECUC-CONTAINER-VALUE>
          </CONTAINERS>
        </ECUC-MODULE-CONFIGURATION-VALUES>
      </ELEMENTS>
    </AR-PACKAGE>
  </AR-PACKAGES>
</AUTOSAR>
"#;

    #[test]
    fn scans_a_minimal_document() {
        let model = scan_ecuc_values(DOC.to_string());
        assert_eq!(
            model.schema.as_ref().map(|schema| schema.release.as_str()),
            Some("00048")
        );
        assert_eq!(model.modules.len(), 1);
        assert_eq!(model.modules[0].short_name, "Mod");
        assert_eq!(model.modules[0].containers.len(), 1);
        let container = &model.modules[0].containers[0];
        assert_eq!(container.container_path, vec!["Pkg", "Mod"]);
        assert_eq!(container.parameters.len(), 1);
        let parameter = &container.parameters[0];
        assert_eq!(parameter.name, "P");
        assert_eq!(parameter.display_value.as_deref(), Some("1"));
        assert!(parameter.numeric);
        assert!(parameter.value_range.is_some());
    }

    #[test]
    fn builds_path_ids_and_rows() {
        let document = Document::new(DOC.to_string());
        let rows = document.rows();
        assert_eq!(rows.len(), 3, "module, container and parameter");
        assert_eq!(rows[0].id, "module:/Pkg/Mod|Mod#0");
        assert_eq!(rows[1].id, "container:Pkg/Mod/Cont#0");
        assert_eq!(rows[2].id, "container:Pkg/Mod/Cont#0/param:P#0");
        assert_eq!(rows[2].value.as_deref(), Some("1"));
        assert_eq!(rows[2].shown_value.as_deref(), Some("1"));
        assert_eq!(rows[2].parameter_type.as_deref(), Some("Integer"));
        assert_eq!(rows[2].subtree_size, 0);
        assert_eq!(rows[0].subtree_size, 2);
    }

    #[test]
    fn a_plain_search_answers_cold_with_the_matcher_then_warms_the_haystack() {
        let mut document = Document::new(DOC.to_string());
        let options = crate::search::SearchOptions::default();
        let cold = document.search("cont", &options).unwrap();
        assert!(
            document.search_haystack.is_none(),
            "the cold answer uses the baseline matcher"
        );
        assert!(
            document.search_haystack_pending,
            "the cold query schedules the warm build"
        );
        document.warm_search_haystack();
        assert!(
            document.search_haystack.is_some(),
            "warming builds the haystack after the response"
        );
        assert!(!document.search_haystack_pending);
        let warm = document.search("cont", &options).unwrap();
        assert_eq!(format!("{cold:?}"), format!("{warm:?}"));
        document.apply_changes(&[]);
        assert!(
            document.search_haystack.is_none(),
            "an edit drops the haystack"
        );
        assert!(!document.search_haystack_pending);
    }

    #[test]
    fn plans_a_value_edit_and_refuses_the_same_value() {
        let document = Document::new(DOC.to_string());
        let rows = document.rows();
        let parameter_id = rows[2].id.clone();
        let plan = edit::plan_value_edit(
            document.model(),
            document.index(),
            document.text(),
            &parameter_id,
            "2",
        );
        assert!(plan.ok, "{:?}", plan.reason);
        assert_eq!(plan.record.as_ref().unwrap().old_text, "1");
        let unchanged = edit::plan_value_edit(
            document.model(),
            document.index(),
            document.text(),
            &parameter_id,
            "1",
        );
        assert!(!unchanged.ok);
        assert_eq!(unchanged.reason.as_deref(), Some("the value is unchanged"));
    }

    #[test]
    fn wraps_a_self_closing_element_without_keeping_the_slash() {
        assert_eq!(edit::wrap_element("<VALUE/>", "x"), "<VALUE>x</VALUE>");
        assert_eq!(edit::wrap_element("<VALUE />", "x"), "<VALUE>x</VALUE>");
        assert_eq!(
            edit::wrap_element("<VALUE a=\"1\">", "x"),
            "<VALUE a=\"1\">x</VALUE>"
        );
    }

    #[test]
    fn applies_a_value_edit_in_place_and_shifts_the_ranges_after_it() {
        let mut document = Document::new(DOC.to_string());
        let before = document.rows()[2].clone();
        let value_at = document
            .text()
            .as_str()
            .find("<VALUE>1</VALUE>")
            .expect("value element")
            + 7;
        let patch = document.apply_change(value_at, value_at + 1, "42");
        assert!(!patch.structural, "a value edit does not move rows");
        assert_eq!(patch.remove, 1);
        assert_eq!(patch.rows.len(), 1);
        assert_eq!(patch.rows[0].id, before.id);
        assert_eq!(patch.rows[0].value.as_deref(), Some("42"));
        assert_eq!(patch.rows[0].shown_value.as_deref(), Some("42"));
        assert_eq!(document.rows()[2].value.as_deref(), Some("42"));

        // The model and the id index moved with the text: a second edit plans and
        // applies against the shifted ranges.
        let plan = edit::plan_value_edit(
            document.model(),
            document.index(),
            document.text(),
            &before.id,
            "7",
        );
        assert!(plan.ok, "{:?}", plan.reason);
        let at = document
            .text()
            .as_str()
            .find("<VALUE>42</VALUE>")
            .expect("shifted value")
            + 7;
        let second = document.apply_change(at, at + 2, "7");
        assert_eq!(second.rows[0].value.as_deref(), Some("7"));
    }

    #[test]
    fn a_grown_value_range_is_replanned_not_reused() {
        let mut document = Document::new(DOC.to_string());
        let id = document.rows()[2].id.clone();
        let first = edit::plan_value_edit(
            document.model(),
            document.index(),
            document.text(),
            &id,
            "1000",
        );
        assert!(first.ok, "{:?}", first.reason);
        let record = first.record.expect("a first plan");
        document.apply_change(
            record.range.start as usize,
            record.range.end as usize,
            &record.new_text,
        );

        // The value span ends exactly at the edit point, so it must be moved here:
        // `shift_range` leaves a range that merely touches the edit alone.
        let second = edit::plan_value_edit(
            document.model(),
            document.index(),
            document.text(),
            &id,
            "7",
        );
        assert!(second.ok, "{:?}", second.reason);
        let record = second.record.expect("a second plan");
        assert_eq!(record.old_text, "1000");
        assert_eq!(record.range.end - record.range.start, 4);
    }

    #[test]
    fn a_change_outside_a_field_takes_the_full_path_without_a_row_patch() {
        let mut document = Document::new(DOC.to_string());
        let patch = document.apply_change(0, 0, " ");
        assert!(patch.rows.is_empty(), "no row changed");
        assert!(document.text().as_str().starts_with(' '));
    }

    #[test]
    fn applies_a_short_name_edit_without_reparsing() {
        let mut document = Document::new(DOC.to_string());
        let at = document
            .text()
            .as_str()
            .find("<SHORT-NAME>Cont</SHORT-NAME>")
            .expect("container short name")
            + "<SHORT-NAME>".len();
        let patch = document.apply_change(at, at + 4, "ContX");
        assert!(!patch.structural, "a rename does not move rows");
        assert_eq!(document.rows().len(), 3);
        assert_eq!(document.rows()[1].id, "container:Pkg/Mod/ContX#0");
        assert_eq!(document.rows()[2].id, "container:Pkg/Mod/ContX#0/param:P#0");
        assert!(document.index().get("container:Pkg/Mod/Cont#0").is_none());
        assert!(document
            .text()
            .as_str()
            .contains("<SHORT-NAME>ContX</SHORT-NAME>"));
    }

    #[test]
    fn applies_a_definition_ref_edit_without_reparsing() {
        let mut document = Document::new(DOC.to_string());
        let marker = "<DEFINITION-REF DEST=\"ECUC-PARAM-CONF-CONTAINER-DEF\">";
        let at = document
            .text()
            .as_str()
            .find(marker)
            .expect("container definition ref")
            + marker.len();
        let length = "/Pkg/Mod/Cont".len();
        let patch = document.apply_change(at, at + length, "/Pkg/Mod/Other");
        assert!(!patch.structural, "a definition edit does not move rows");
        assert_eq!(document.rows()[1].id, "container:Pkg/Mod/Cont#0");
        assert_eq!(document.rows()[1].label, "Other");
        assert_eq!(document.rows()[1].definition_ref, "/Pkg/Mod/Other");
    }

    const RENAME_DOC: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<AUTOSAR xmlns="http://autosar.org/schema/r4.0">
  <AR-PACKAGES>
    <AR-PACKAGE>
      <SHORT-NAME>Pkg</SHORT-NAME>
      <ELEMENTS>
        <ECUC-MODULE-CONFIGURATION-VALUES>
          <SHORT-NAME>Mod</SHORT-NAME>
          <DEFINITION-REF DEST="ECUC-MODULE-DEF">/Pkg/Mod</DEFINITION-REF>
          <CONTAINERS>
            <ECUC-CONTAINER-VALUE>
              <SHORT-NAME>Alpha</SHORT-NAME>
              <DEFINITION-REF DEST="ECUC-PARAM-CONF-CONTAINER-DEF">/Pkg/Mod/Alpha</DEFINITION-REF>
              <SUB-CONTAINERS>
                <ECUC-CONTAINER-VALUE>
                  <SHORT-NAME>Inner</SHORT-NAME>
                  <DEFINITION-REF DEST="ECUC-PARAM-CONF-CONTAINER-DEF">/Pkg/Mod/Alpha/Inner</DEFINITION-REF>
                  <PARAMETER-VALUES>
                    <ECUC-NUMERICAL-PARAM-VALUE>
                      <DEFINITION-REF DEST="ECUC-INTEGER-PARAM-DEF">/Pkg/Mod/Alpha/Inner/P</DEFINITION-REF>
                      <VALUE>1</VALUE>
                    </ECUC-NUMERICAL-PARAM-VALUE>
                  </PARAMETER-VALUES>
                </ECUC-CONTAINER-VALUE>
              </SUB-CONTAINERS>
              <PARAMETER-VALUES>
                <ECUC-TEXTUAL-PARAM-VALUE>
                  <DEFINITION-REF DEST="ECUC-STRING-PARAM-DEF">/Pkg/Mod/Alpha/Q</DEFINITION-REF>
                  <VALUE>text</VALUE>
                </ECUC-TEXTUAL-PARAM-VALUE>
              </PARAMETER-VALUES>
              <REFERENCE-VALUES>
                <ECUC-REFERENCE-VALUE>
                  <DEFINITION-REF DEST="ECUC-REFERENCE-DEF">/Pkg/Mod/Alpha/R</DEFINITION-REF>
                  <VALUE-REF DEST="ECUC-CONTAINER-VALUE">/Pkg/Mod/Alpha/Inner</VALUE-REF>
                </ECUC-REFERENCE-VALUE>
              </REFERENCE-VALUES>
            </ECUC-CONTAINER-VALUE>
            <ECUC-CONTAINER-VALUE>
              <SHORT-NAME>Beta</SHORT-NAME>
              <DEFINITION-REF DEST="ECUC-PARAM-CONF-CONTAINER-DEF">/Pkg/Mod/Beta</DEFINITION-REF>
            </ECUC-CONTAINER-VALUE>
          </CONTAINERS>
        </ECUC-MODULE-CONFIGURATION-VALUES>
      </ELEMENTS>
    </AR-PACKAGE>
  </AR-PACKAGES>
</AUTOSAR>"#;

    /// A rename must leave the rows byte-for-byte equal to a rebuild from the model.
    fn assert_matches_rebuild(document: &Document) {
        let rebuilt = build_rows(&document.model, &document.suffix_index, &document.options);
        assert_eq!(
            serde_json::to_value(document.rows()).unwrap(),
            serde_json::to_value(&rebuilt).unwrap(),
        );
    }

    fn rename(document: &mut Document, old: &str, new: &str) -> Patch {
        let marker = format!("<SHORT-NAME>{old}</SHORT-NAME>");
        let at = document.text().as_str().find(&marker).expect("short name") + "<SHORT-NAME>".len();
        document.apply_change(at, at + old.len(), new)
    }

    #[test]
    fn a_container_rename_updates_only_its_subtree_and_matches_a_rebuild() {
        let mut document = Document::new(RENAME_DOC.to_string());
        let subtree = document.rows()[1].subtree_size as usize + 1;
        let patch = rename(&mut document, "Alpha", "Renamed");
        assert!(!patch.structural, "a rename does not move rows");
        assert_eq!(patch.rows.len(), subtree);
        assert_eq!(patch.remove, subtree);

        assert_eq!(document.rows()[1].id, "container:Pkg/Mod/Renamed#0");
        assert_eq!(document.rows()[1].short_name.as_deref(), Some("Renamed"));
        assert_eq!(document.rows()[1].meta[0].text, "\"Renamed\"");
        assert_eq!(document.rows()[1].haystack, "alpha renamed \"renamed\"");
        assert!(document
            .rows()
            .iter()
            .any(|row| row.id == "container:Pkg/Mod/Renamed/Inner#0"));
        assert!(document
            .rows()
            .iter()
            .any(|row| row.id == "container:Pkg/Mod/Renamed#0/param:Q#0"));
        // The untouched sibling keeps its id and order.
        assert!(document
            .rows()
            .iter()
            .any(|row| row.id == "container:Pkg/Mod/Beta#0"));
        assert_matches_rebuild(&document);
    }

    #[test]
    fn a_module_rename_updates_its_containers_and_matches_a_rebuild() {
        let mut document = Document::new(RENAME_DOC.to_string());
        let patch = rename(&mut document, "Mod", "Module2");
        assert!(!patch.structural, "a module rename does not move rows");
        assert_eq!(document.rows()[0].id, "module:/Pkg/Mod|Module2#0");
        assert_eq!(document.rows()[1].id, "container:Pkg/Module2/Alpha#0");
        assert!(document
            .rows()
            .iter()
            .any(|row| row.id == "container:Pkg/Module2/Alpha/Inner#0"));
        assert!(document.rows()[1].parent_id.as_deref() == Some("module:/Pkg/Mod|Module2#0"));
        assert_matches_rebuild(&document);
    }

    #[test]
    fn a_no_op_short_name_edit_produces_an_empty_patch() {
        let mut document = Document::new(RENAME_DOC.to_string());
        let patch = rename(&mut document, "Alpha", "Alpha");
        assert!(!patch.structural);
        assert_eq!(patch.remove, 0);
        assert!(patch.rows.is_empty());
        assert_matches_rebuild(&document);
    }

    #[test]
    fn a_duplicate_sibling_short_name_takes_the_full_path() {
        const DUP: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<AUTOSAR xmlns="http://autosar.org/schema/r4.0">
  <AR-PACKAGES>
    <AR-PACKAGE>
      <SHORT-NAME>Pkg</SHORT-NAME>
      <ELEMENTS>
        <ECUC-MODULE-CONFIGURATION-VALUES>
          <SHORT-NAME>Mod</SHORT-NAME>
          <DEFINITION-REF DEST="ECUC-MODULE-DEF">/Pkg/Mod</DEFINITION-REF>
          <CONTAINERS>
            <ECUC-CONTAINER-VALUE>
              <SHORT-NAME>Dup</SHORT-NAME>
              <DEFINITION-REF DEST="ECUC-PARAM-CONF-CONTAINER-DEF">/Pkg/Mod/A</DEFINITION-REF>
            </ECUC-CONTAINER-VALUE>
            <ECUC-CONTAINER-VALUE>
              <SHORT-NAME>Dup</SHORT-NAME>
              <DEFINITION-REF DEST="ECUC-PARAM-CONF-CONTAINER-DEF">/Pkg/Mod/B</DEFINITION-REF>
            </ECUC-CONTAINER-VALUE>
          </CONTAINERS>
        </ECUC-MODULE-CONFIGURATION-VALUES>
      </ELEMENTS>
    </AR-PACKAGE>
  </AR-PACKAGES>
</AUTOSAR>"#;
        let mut document = Document::new(DUP.to_string());
        let marker = "<SHORT-NAME>Dup</SHORT-NAME>";
        let at = document
            .text()
            .as_str()
            .rfind(marker)
            .expect("second duplicate")
            + "<SHORT-NAME>".len();
        let patch = document.apply_change(at, at + 3, "Dup2");
        assert!(!patch.structural);
        // The survivor keeps ordinal 0; the renamed one starts a fresh group.
        assert!(document
            .rows()
            .iter()
            .any(|row| row.id == "container:Pkg/Mod/Dup#0"));
        assert!(document
            .rows()
            .iter()
            .any(|row| row.id == "container:Pkg/Mod/Dup2#0"));
        assert_matches_rebuild(&document);
    }

    #[test]
    fn a_sibling_definition_ref_tie_takes_the_full_path() {
        const TIE: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<AUTOSAR xmlns="http://autosar.org/schema/r4.0">
  <AR-PACKAGES>
    <AR-PACKAGE>
      <SHORT-NAME>Pkg</SHORT-NAME>
      <ELEMENTS>
        <ECUC-MODULE-CONFIGURATION-VALUES>
          <SHORT-NAME>Mod</SHORT-NAME>
          <DEFINITION-REF DEST="ECUC-MODULE-DEF">/Pkg/Mod</DEFINITION-REF>
          <CONTAINERS>
            <ECUC-CONTAINER-VALUE>
              <SHORT-NAME>Aaa</SHORT-NAME>
              <DEFINITION-REF DEST="ECUC-PARAM-CONF-CONTAINER-DEF">/Pkg/Mod/Tie</DEFINITION-REF>
            </ECUC-CONTAINER-VALUE>
            <ECUC-CONTAINER-VALUE>
              <SHORT-NAME>Zzz</SHORT-NAME>
              <DEFINITION-REF DEST="ECUC-PARAM-CONF-CONTAINER-DEF">/Pkg/Mod/Tie</DEFINITION-REF>
            </ECUC-CONTAINER-VALUE>
          </CONTAINERS>
        </ECUC-MODULE-CONFIGURATION-VALUES>
      </ELEMENTS>
    </AR-PACKAGE>
  </AR-PACKAGES>
</AUTOSAR>"#;
        let mut document = Document::new(TIE.to_string());
        // Both share the definition ref, so identity decides: the rename moves Aaa
        // behind Zzz, which only the rebuild knows.
        let patch = rename(&mut document, "Aaa", "Zzzz");
        assert!(!patch.structural);
        let kinds: Vec<&str> = document
            .rows()
            .iter()
            .filter(|row| row.kind == "container")
            .map(|row| row.id.as_str())
            .collect();
        assert_eq!(
            kinds,
            vec!["container:Pkg/Mod/Zzz#0", "container:Pkg/Mod/Zzzz#0"]
        );
        assert_matches_rebuild(&document);
    }

    fn assert_local_parity(document: &Document) {
        let fresh = Document::new(document.text().as_str().to_string());
        assert_eq!(
            serde_json::to_value(document.rows()).unwrap(),
            serde_json::to_value(fresh.rows()).unwrap(),
            "rows match a full parse"
        );
        assert_eq!(
            format!("{:?}", document.model().packages),
            format!("{:?}", fresh.model().packages),
            "packages match"
        );
        assert_eq!(
            format!("{:?}", document.model().modules),
            format!("{:?}", fresh.model().modules),
            "modules match"
        );
        assert_eq!(
            format!("{:?}", document.model().path_index.entries()),
            format!("{:?}", fresh.model().path_index.entries()),
            "path index matches"
        );
        assert_eq!(
            document.model().spans,
            fresh.model().spans,
            "span map matches"
        );
        assert_eq!(
            document.spans().len(),
            fresh.spans().len(),
            "span map count matches a full parse"
        );
    }

    #[test]
    fn inserting_a_parameter_localizes_to_its_container_and_matches_a_full_parse() {
        let mut document = Document::new(DOC.to_string());
        let marker = "<PARAMETER-VALUES>";
        let at = document
            .text()
            .as_str()
            .find(marker)
            .expect("parameter values")
            + marker.len();
        let inserted = r#"
                <ECUC-NUMERICAL-PARAM-VALUE>
                  <DEFINITION-REF DEST="ECUC-INTEGER-PARAM-DEF">/Pkg/Mod/Cont/Q</DEFINITION-REF>
                  <VALUE>2</VALUE>
                </ECUC-NUMERICAL-PARAM-VALUE>"#;
        let patch = document.apply_change(at, at, inserted);
        assert_eq!(patch.reparse, Reparse::Local);
        assert!(patch.structural);
        assert!(document
            .rows()
            .iter()
            .any(|row| row.id == "container:Pkg/Mod/Cont#0/param:Q#0"));
        assert_local_parity(&document);
    }

    #[test]
    fn deleting_a_parameter_localizes_to_its_container_and_matches_a_full_parse() {
        let mut document = Document::new(DOC.to_string());
        let marker = "<ECUC-NUMERICAL-PARAM-VALUE>";
        let start = document.text().as_str().find(marker).expect("parameter");
        let end = start
            + document.text().as_str()[start..]
                .find("</ECUC-NUMERICAL-PARAM-VALUE>")
                .expect("parameter end")
            + "</ECUC-NUMERICAL-PARAM-VALUE>".len();
        let patch = document.apply_change(start, end, "");
        assert_eq!(
            patch.reparse,
            Reparse::Local,
            "reason: {:?}",
            patch.reparse_reason
        );
        assert!(patch.structural);
        assert!(!document
            .rows()
            .iter()
            .any(|row| row.id == "container:Pkg/Mod/Cont#0/param:P#0"));
        assert_local_parity(&document);
    }

    #[test]
    fn deleting_a_whole_container_localizes_to_its_module_and_matches_a_full_parse() {
        let mut document = Document::new(RENAME_DOC.to_string());
        let beta = document
            .text()
            .as_str()
            .find("<SHORT-NAME>Beta</SHORT-NAME>")
            .unwrap();
        let marker = "<ECUC-CONTAINER-VALUE>";
        let start = document.text().as_str()[..beta]
            .rfind(marker)
            .expect("Beta container");
        let end = beta
            + document.text().as_str()[beta..]
                .find("</ECUC-CONTAINER-VALUE>")
                .expect("Beta end")
            + "</ECUC-CONTAINER-VALUE>".len();
        let patch = document.apply_change(start, end, "");
        assert_eq!(patch.reparse, Reparse::Local);
        assert_local_parity(&document);
    }

    #[test]
    fn inserting_a_container_localizes_to_its_module_and_matches_a_full_parse() {
        let mut document = Document::new(DOC.to_string());
        let marker = "</CONTAINERS>";
        let at = document
            .text()
            .as_str()
            .find(marker)
            .expect("containers end");
        let inserted = r#"<ECUC-CONTAINER-VALUE>
              <SHORT-NAME>Extra</SHORT-NAME>
              <DEFINITION-REF DEST="ECUC-PARAM-CONF-CONTAINER-DEF">/Pkg/Mod/Extra</DEFINITION-REF>
            </ECUC-CONTAINER-VALUE>
            "#;
        let patch = document.apply_change(at, at, inserted);
        assert_eq!(
            patch.reparse,
            Reparse::Local,
            "reason: {:?}",
            patch.reparse_reason
        );
        assert!(patch.structural);
        assert!(document
            .rows()
            .iter()
            .any(|row| row.id == "container:Pkg/Mod/Extra#0"));
        assert_local_parity(&document);
    }

    #[test]
    fn inserting_a_module_localizes_to_its_package_and_matches_a_full_parse() {
        let mut document = Document::new(DOC.to_string());
        let marker = "</ELEMENTS>";
        let at = document.text().as_str().find(marker).expect("elements end");
        let inserted = r#"<ECUC-MODULE-CONFIGURATION-VALUES>
          <SHORT-NAME>Mod2</SHORT-NAME>
          <DEFINITION-REF DEST="ECUC-MODULE-DEF">/Pkg/Mod2</DEFINITION-REF>
        </ECUC-MODULE-CONFIGURATION-VALUES>
        "#;
        let patch = document.apply_change(at, at, inserted);
        assert_eq!(
            patch.reparse,
            Reparse::Local,
            "reason: {:?}",
            patch.reparse_reason
        );
        assert!(patch.structural);
        assert!(document
            .rows()
            .iter()
            .any(|row| row.id == "module:/Pkg/Mod2|Mod2#0"));
        assert_local_parity(&document);
    }

    #[test]
    fn edits_refused_by_the_localized_path_take_the_full_reparse() {
        let mut document = Document::new(DOC.to_string());
        let patch = document.apply_change(0, 0, " ");
        assert_eq!(patch.reparse, Reparse::Full);
        assert_eq!(patch.reparse_reason.as_deref(), Some("outside-node"));

        let mut malformed = Document::new(DOC.to_string());
        let marker = "<PARAMETER-VALUES>";
        let at = malformed.text().as_str().find(marker).unwrap() + marker.len();
        let patch = malformed.apply_change(at, at, "<ECUC-CONTAINER-VALUE>");
        assert_eq!(patch.reparse, Reparse::Full);
        assert_eq!(patch.reparse_reason.as_deref(), Some("malformed-fragment"));

        let mut crossing = Document::new(RENAME_DOC.to_string());
        let beta = crossing
            .text()
            .as_str()
            .find("<SHORT-NAME>Beta</SHORT-NAME>")
            .unwrap()
            + "<SHORT-NAME>".len();
        let alpha = crossing
            .text()
            .as_str()
            .find("<SHORT-NAME>Alpha</SHORT-NAME>")
            .unwrap()
            + "<SHORT-NAME>".len();
        // One change starting in one container and ending in a sibling crosses slots.
        let patch = crossing.apply_change(alpha, beta + 4, "Cross");
        assert_eq!(patch.reparse, Reparse::Full);
        assert_eq!(patch.reparse_reason.as_deref(), Some("slot-boundary"));

        let mut oversized = Document::new(DOC.to_string());
        let marker = "<PARAMETER-VALUES>";
        let at = oversized.text().as_str().find(marker).unwrap() + marker.len();
        let huge = " ".repeat(MAX_LOCAL_DELTA_UTF16 as usize + 1);
        let patch = oversized.apply_change(at, at, &huge);
        assert_eq!(patch.reparse, Reparse::Full);
        assert_eq!(patch.reparse_reason.as_deref(), Some("size-delta"));
    }

    fn fixture_files(dir: &std::path::Path, out: &mut Vec<std::path::PathBuf>) {
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                fixture_files(&path, out);
            } else if path.extension().and_then(|ext| ext.to_str()) == Some("arxml") {
                out.push(path);
            }
        }
    }

    fn assert_document_parity(document: &Document, label: &str) {
        let fresh = Document::new(document.text().as_str().to_string());
        assert_eq!(
            serde_json::to_value(document.rows()).unwrap(),
            serde_json::to_value(fresh.rows()).unwrap(),
            "rows match a full parse for {label}"
        );
        assert_eq!(
            format!("{:?}", document.model().packages),
            format!("{:?}", fresh.model().packages),
            "packages match for {label}"
        );
        assert_eq!(
            format!("{:?}", document.model().modules),
            format!("{:?}", fresh.model().modules),
            "nodes/references/definitions match for {label}"
        );
        assert_eq!(
            format!("{:?}", document.model().path_index.entries()),
            format!("{:?}", fresh.model().path_index.entries()),
            "path index matches for {label}"
        );
        assert_eq!(
            document.model().spans,
            fresh.model().spans,
            "span map matches for {label}"
        );
    }

    #[test]
    fn fixture_corpus_local_splice_matches_full_parse() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../src/test/fixtures");
        let mut files = Vec::new();
        fixture_files(&root, &mut files);
        files.sort();
        let mut edits = 0;
        let mut localized = 0;
        for file in files {
            let Ok(text) = std::fs::read_to_string(&file) else {
                continue;
            };
            let label = file.display().to_string();
            if let Some(at) = text.find("</PARAMETER-VALUES>") {
                let inserted = r#"<ECUC-NUMERICAL-PARAM-VALUE><DEFINITION-REF DEST="ECUC-INTEGER-PARAM-DEF">/Pkg/Mod/Inserted</DEFINITION-REF><VALUE>7</VALUE></ECUC-NUMERICAL-PARAM-VALUE>"#;
                let mut document = Document::new(text.clone());
                let patch = document.apply_change(at, at, inserted);
                edits += 1;
                if patch.reparse == Reparse::Local {
                    localized += 1;
                }
                assert_document_parity(&document, &format!("{label} insert"));
            }
            if let (Some(start), Some(relative_end)) = (
                text.find("<ECUC-NUMERICAL-PARAM-VALUE>"),
                text.find("</ECUC-NUMERICAL-PARAM-VALUE>"),
            ) {
                if relative_end >= start {
                    let end = relative_end + "</ECUC-NUMERICAL-PARAM-VALUE>".len();
                    let mut document = Document::new(text.clone());
                    let patch = document.apply_change(start, end, "");
                    edits += 1;
                    if patch.reparse == Reparse::Local {
                        localized += 1;
                    }
                    assert_document_parity(&document, &format!("{label} delete"));
                }
            }
        }
        assert!(edits > 4, "corpus edits exercised: {edits}");
        assert!(
            localized * 2 >= edits,
            "most corpus structural edits localized: {localized}/{edits}"
        );
    }
}
