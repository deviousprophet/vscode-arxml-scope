//! Path-based node ids.
//!
//! An id is derived from the node's own path — the container short-name chain, the
//! `DEFINITION-REF`, its tail — and never from an array index, so it survives a
//! re-scan that reorders nodes. Siblings sharing a tail are told apart by a
//! declaration-order ordinal, which is why the index is built from the raw model
//! rather than from the display-ordered view.
//!
//! The id is looked up by a node's range: ranges are unique per element, so the
//! row builder can ask "what is this node called" without carrying references.

use std::collections::{HashMap, HashSet};

use super::model::{ContainerNode, EcucDocumentModel, Range};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NodeKind {
    Module,
    Container,
    Parameter,
    Reference,
}

impl NodeKind {
    pub fn as_str(self) -> &'static str {
        match self {
            NodeKind::Module => "module",
            NodeKind::Container => "container",
            NodeKind::Parameter => "parameter",
            NodeKind::Reference => "reference",
        }
    }
}

#[derive(Clone, Debug)]
pub struct NodeEntry {
    pub id: String,
    pub kind: NodeKind,
    pub label: String,
    pub path: Option<String>,
    pub range: Range,
}

#[derive(Default)]
pub struct NodeIndex {
    by_id: HashMap<String, NodeEntry>,
    by_range: HashMap<(u32, u32), String>,
    sorted: Vec<String>,
}

impl NodeIndex {
    pub fn get(&self, id: &str) -> Option<&NodeEntry> {
        self.by_id.get(id)
    }

    /// The id this index assigned to the node occupying `range`.
    pub fn id_of(&self, range: Range) -> Option<&str> {
        self.by_range
            .get(&(range.start, range.end))
            .map(String::as_str)
    }

    pub fn entry_at(&self, range: Range) -> Option<&NodeEntry> {
        self.id_of(range).and_then(|id| self.get(id))
    }

    /// Entries ordered by range start, widest range first: the innermost-node lookup.
    pub fn sorted(&self) -> impl Iterator<Item = &NodeEntry> {
        self.sorted.iter().filter_map(|id| self.by_id.get(id))
    }

    pub fn len(&self) -> usize {
        self.by_id.len()
    }

    pub fn is_empty(&self) -> bool {
        self.by_id.is_empty()
    }

    pub fn iter(&self) -> impl Iterator<Item = &NodeEntry> {
        self.by_id.values()
    }

    fn add(&mut self, entry: NodeEntry) {
        self.by_range
            .insert((entry.range.start, entry.range.end), entry.id.clone());
        self.by_id.insert(entry.id.clone(), entry);
    }

    /// Moves every node's range and re-keys the range lookup.
    pub fn shift(&mut self, pos: u32, delta: i32) {
        self.by_range.clear();
        for entry in self.by_id.values_mut() {
            super::model::shift_range(&mut entry.range, pos, delta);
            self.by_range
                .insert((entry.range.start, entry.range.end), entry.id.clone());
        }
    }

    /// Re-keys one renamed node and every descendant in place.
    ///
    /// The subtree is selected by range containment, so a sibling whose id happens to
    /// share a string prefix is never touched. `old_path`/`new_path` are the node's
    /// hierarchical paths; every id of the subtree — the node itself included — is
    /// prefixed with `container:<path without the leading slash>`, and the node's own
    /// id is replaced by `new_id` verbatim (it also carries the changed short name for
    /// a module). Paths are moved to the new prefix as well.
    ///
    /// Changes nothing and returns `false` when the node, its path, or a consistent
    /// subtree prefix is missing, or when a new id would take another node's id.
    pub fn rename_subtree(
        &mut self,
        old_id: &str,
        old_path: Option<&str>,
        new_id: &str,
        new_path: Option<&str>,
    ) -> bool {
        let (Some(root), Some(old_path), Some(new_path)) =
            (self.by_id.get(old_id), old_path, new_path)
        else {
            return false;
        };
        let range = root.range;
        let old_prefix = format!("container:{}", old_path.trim_start_matches('/'));
        let new_prefix = format!("container:{}", new_path.trim_start_matches('/'));

        let mut renames: Vec<(String, String)> = Vec::new();
        for entry in self.by_id.values() {
            if entry.range.start < range.start || entry.range.end > range.end {
                continue;
            }
            let next_id = if entry.id == old_id {
                new_id.to_string()
            } else if let Some(rest) = entry.id.strip_prefix(&old_prefix) {
                format!("{new_prefix}{rest}")
            } else {
                return false;
            };
            renames.push((entry.id.clone(), next_id));
        }

        // A new id must not collide with a node outside the renamed subtree.
        let renamed: HashSet<&str> = renames.iter().map(|(old, _)| old.as_str()).collect();
        for (_, next_id) in &renames {
            if self.by_id.contains_key(next_id) && !renamed.contains(next_id.as_str()) {
                return false;
            }
        }

        let new_name = new_path.rsplit('/').next().unwrap_or_default();
        for (old, next_id) in &renames {
            let Some(mut entry) = self.by_id.remove(old) else {
                return false;
            };
            if let Some(path) = entry.path.as_mut() {
                if let Some(rest) = path.strip_prefix(old_path) {
                    *path = format!("{new_path}{rest}");
                }
            }
            if old == old_id {
                entry.label = new_name.to_string();
            }
            entry.id = next_id.clone();
            self.by_range
                .insert((entry.range.start, entry.range.end), next_id.clone());
            self.by_id.insert(next_id.clone(), entry);
        }

        let mapping: HashMap<&str, &str> = renames
            .iter()
            .map(|(old, next)| (old.as_str(), next.as_str()))
            .collect();
        for id in &mut self.sorted {
            if let Some(next) = mapping.get(id.as_str()) {
                *id = (*next).to_string();
            }
        }
        true
    }

    fn finish(&mut self) {
        self.sorted = self.by_id.keys().cloned().collect();
        self.sorted.sort_by(|left, right| {
            let a = &self.by_id[left];
            let b = &self.by_id[right];
            a.range
                .start
                .cmp(&b.range.start)
                .then(b.range.end.cmp(&a.range.end))
        });
    }
}

/// Builds the id index for every node of a model.
pub fn build_node_index(model: &EcucDocumentModel) -> NodeIndex {
    let mut index = NodeIndex::default();
    let mut ordinals: HashMap<String, u32> = HashMap::new();
    let mut path_by_range: HashMap<(u32, u32), String> = HashMap::new();
    for (path, range) in model.path_index.entries() {
        path_by_range
            .entry((range.start, range.end))
            .or_insert_with(|| path.clone());
    }

    let mut add =
        |index: &mut NodeIndex, id: String, kind: NodeKind, label: String, range: Range| {
            let path = path_by_range.get(&(range.start, range.end)).cloned();
            index.add(NodeEntry {
                id,
                kind,
                label,
                path,
                range,
            });
        };

    for module in &model.modules {
        let name = format!("{}|{}", module.definition_ref, module.short_name);
        let ordinal = next_ordinal(&mut ordinals, "", "module", &name);
        add(
            &mut index,
            format!("module:{name}#{ordinal}"),
            NodeKind::Module,
            module.short_name.clone(),
            module.range,
        );
        for container in &module.containers {
            visit_container(&mut index, &mut ordinals, &mut add, container);
        }
    }

    index.finish();
    index
}

fn next_ordinal(ordinals: &mut HashMap<String, u32>, owner: &str, kind: &str, name: &str) -> u32 {
    let key = format!("{owner}|{kind}|{name}");
    let next = ordinals.get(&key).copied().unwrap_or(0);
    ordinals.insert(key, next + 1);
    next
}

fn visit_container(
    index: &mut NodeIndex,
    ordinals: &mut HashMap<String, u32>,
    add: &mut impl FnMut(&mut NodeIndex, String, NodeKind, String, Range),
    container: &ContainerNode,
) {
    let owner = container.container_path.join("/");
    let ordinal = next_ordinal(ordinals, &owner, "container", &container.short_name);
    let id = format!("container:{owner}/{}#{ordinal}", container.short_name);
    add(
        index,
        id.clone(),
        NodeKind::Container,
        container.short_name.clone(),
        container.range,
    );
    for parameter in &container.parameters {
        let ordinal = next_ordinal(ordinals, &id, "param", &parameter.name);
        add(
            index,
            format!("{id}/param:{}#{ordinal}", parameter.name),
            NodeKind::Parameter,
            parameter.name.clone(),
            parameter.range,
        );
    }
    for reference in &container.references {
        let ordinal = next_ordinal(ordinals, &id, "ref", &reference.name);
        add(
            index,
            format!("{id}/ref:{}#{ordinal}", reference.name),
            NodeKind::Reference,
            reference.name.clone(),
            reference.range,
        );
    }
    for child in &container.containers {
        visit_container(index, ordinals, add, child);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ecuc::scanner::scan_ecuc_values;

    const DOC: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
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

    #[test]
    fn rekeys_a_container_and_its_children_in_place() {
        let model = scan_ecuc_values(DOC.to_string());
        let mut index = build_node_index(&model);
        assert!(index.rename_subtree(
            "container:Pkg/Mod/Alpha#0",
            Some("/Pkg/Mod/Alpha"),
            "container:Pkg/Mod/Renamed#0",
            Some("/Pkg/Mod/Renamed"),
        ));

        assert!(index.get("container:Pkg/Mod/Alpha#0").is_none());
        assert_eq!(
            index.get("container:Pkg/Mod/Renamed#0").unwrap().kind,
            NodeKind::Container
        );
        assert_eq!(
            index
                .get("container:Pkg/Mod/Renamed#0/param:Q#0")
                .unwrap()
                .kind,
            NodeKind::Parameter
        );
        assert_eq!(
            index.get("container:Pkg/Mod/Renamed/Inner#0").unwrap().kind,
            NodeKind::Container
        );
        assert_eq!(
            index
                .get("container:Pkg/Mod/Renamed/Inner#0/param:P#0")
                .unwrap()
                .kind,
            NodeKind::Parameter
        );
        // A sibling whose id shares the string prefix is untouched.
        assert!(index.get("container:Pkg/Mod/Beta#0").is_some());

        let range = index.get("container:Pkg/Mod/Renamed#0").unwrap().range;
        assert_eq!(index.id_of(range), Some("container:Pkg/Mod/Renamed#0"));
        assert!(index
            .sorted()
            .any(|entry| entry.id == "container:Pkg/Mod/Renamed/Inner#0"));
        assert_eq!(
            index
                .get("container:Pkg/Mod/Renamed/Inner#0")
                .unwrap()
                .path
                .as_deref(),
            Some("/Pkg/Mod/Renamed/Inner")
        );
    }

    #[test]
    fn rekeys_every_container_of_a_renamed_module() {
        let model = scan_ecuc_values(DOC.to_string());
        let mut index = build_node_index(&model);
        assert!(index.rename_subtree(
            "module:/Pkg/Mod|Mod#0",
            Some("/Pkg/Mod"),
            "module:/Pkg/Mod|Module2#0",
            Some("/Pkg/Module2"),
        ));

        assert!(index.get("module:/Pkg/Mod|Mod#0").is_none());
        let module = index.get("module:/Pkg/Mod|Module2#0").unwrap();
        assert_eq!(module.label, "Module2");
        assert_eq!(module.kind, NodeKind::Module);
        assert!(index.get("container:Pkg/Module2/Alpha#0").is_some());
        assert!(index
            .get("container:Pkg/Module2/Alpha#0/param:Q#0")
            .is_some());
        assert!(index.get("container:Pkg/Module2/Alpha/Inner#0").is_some());
        assert!(index.get("container:Pkg/Mod/Alpha#0").is_none());
    }

    #[test]
    fn a_no_op_rename_keeps_the_ids() {
        let model = scan_ecuc_values(DOC.to_string());
        let mut index = build_node_index(&model);
        assert!(index.rename_subtree(
            "container:Pkg/Mod/Alpha#0",
            Some("/Pkg/Mod/Alpha"),
            "container:Pkg/Mod/Alpha#0",
            Some("/Pkg/Mod/Alpha"),
        ));
        assert!(index.get("container:Pkg/Mod/Alpha#0").is_some());
        assert!(index.get("container:Pkg/Mod/Alpha/Inner#0").is_some());
        assert_eq!(index.sorted().count(), 6);
    }

    #[test]
    fn a_missing_path_refuses_the_rename() {
        let model = scan_ecuc_values(DOC.to_string());
        let mut index = build_node_index(&model);
        assert!(!index.rename_subtree(
            "container:Pkg/Mod/Alpha#0",
            None,
            "container:Pkg/Mod/Renamed#0",
            Some("/Pkg/Mod/Renamed"),
        ));
        assert!(index.get("container:Pkg/Mod/Alpha#0").is_some());
    }
}
