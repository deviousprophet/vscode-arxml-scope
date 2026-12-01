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

pub use model::{EcucDocumentModel, Range, SortMode};
pub use node_id::{build_node_index, NodeIndex};
pub use projection::project as project_index;
pub use rows::{build_rows, Row, RowOptions};
pub use scanner::scan_ecuc_values;
pub use text::SourceText;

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
    options: RowOptions,
    rows: Vec<Row>,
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
            options,
            rows: Vec::new(),
        };
        document.rescan();
        document
    }

    fn rescan(&mut self) {
        self.model = scanner::scan_ecuc_values(self.text.as_str().to_string());
        self.index = build_node_index(&self.model);
        self.rows = build_rows(&self.model, &self.options);
    }

    pub fn text_len(&self) -> usize {
        self.text.len_utf16()
    }

    pub fn text(&self) -> &SourceText {
        &self.text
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
        self.rows = build_rows(&self.model, &self.options);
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
        self.text = SourceText::new(text);
        let previous = std::mem::take(&mut self.rows);
        self.rescan();
        diff_rows(&previous, &self.rows)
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
            });
        }
        let previous = std::mem::take(&mut self.rows);
        self.index = build_node_index(&self.model);
        self.rows = build_rows(&self.model, &self.options);
        Some(diff_rows(&previous, &self.rows))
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

/// One contiguous replacement in display order.
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Patch {
    pub at: usize,
    pub remove: usize,
    pub rows: Vec<Row>,
    /// True when rows shifted; a false patch can be applied in place by the page.
    pub structural: bool,
}

/// The prefix/suffix comparison that turns two row stores into one replacement.
fn diff_rows(previous: &[Row], next: &[Row]) -> Patch {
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
    }
}

fn same_identity(left: &Row, right: &Row) -> bool {
    left.id == right.id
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

fn set_field_in(
    modules: &mut [model::ModuleNode],
    node_range: Range,
    field: FieldKind,
    value: &str,
    delta: i32,
) -> bool {
    for module in modules.iter_mut() {
        if module.range == node_range {
            apply_field(
                &mut module.short_name,
                &mut module.short_name_range,
                &mut module.definition_ref,
                &mut module.definition_ref_range,
                field,
                value,
                delta,
            );
            return true;
        }
        if set_field_in_containers(&mut module.containers, node_range, field, value, delta) {
            return true;
        }
    }
    false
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
            apply_field(
                &mut container.short_name,
                &mut container.short_name_range,
                &mut container.definition_ref,
                &mut container.definition_ref_range,
                field,
                value,
                delta,
            );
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
}
