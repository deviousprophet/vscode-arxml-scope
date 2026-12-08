//! Document symbols for one ECUC-Values model, in declaration order.

use serde::{Deserialize, Serialize};

use crate::ecuc::model::{
    ContainerNode, EcucDocumentModel, ModuleNode, ParameterNode, Range, ReferenceNode,
};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SymbolData {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    pub kind: String,
    pub range: Range,
    pub selection_range: Range,
    pub children: Vec<SymbolData>,
}

pub fn document_symbols(model: &EcucDocumentModel) -> Vec<SymbolData> {
    model.modules.iter().map(module_symbol).collect()
}

fn module_symbol(module: &ModuleNode) -> SymbolData {
    SymbolData {
        name: if module.short_name.is_empty() {
            tail(&module.definition_ref).to_string()
        } else {
            module.short_name.clone()
        },
        detail: Some(module.definition_ref.clone()),
        kind: "module".to_string(),
        range: module.range,
        selection_range: module.short_name_range.unwrap_or(module.range),
        children: module.containers.iter().map(container_symbol).collect(),
    }
}

fn container_name(container: &ContainerNode) -> String {
    if container.short_name.is_empty() {
        tail(&container.definition_ref).to_string()
    } else {
        container.short_name.clone()
    }
}

fn container_children(container: &ContainerNode) -> Vec<SymbolData> {
    let mut children: Vec<SymbolData> = container.parameters.iter().map(parameter_symbol).collect();
    children.extend(container.references.iter().map(reference_symbol));
    children.extend(container.containers.iter().map(container_symbol));
    children
}

fn container_symbol(container: &ContainerNode) -> SymbolData {
    SymbolData {
        name: container_name(container),
        detail: Some(container.definition_ref.clone()),
        kind: "container".to_string(),
        range: container.range,
        selection_range: container.short_name_range.unwrap_or(container.range),
        children: container_children(container),
    }
}

fn parameter_symbol(parameter: &ParameterNode) -> SymbolData {
    SymbolData {
        name: parameter.name.clone(),
        detail: Some(parameter.definition_ref.clone()),
        kind: "parameter".to_string(),
        range: parameter.range,
        selection_range: parameter.definition_ref_range.unwrap_or(parameter.range),
        children: Vec::new(),
    }
}

fn reference_symbol(reference: &ReferenceNode) -> SymbolData {
    SymbolData {
        name: reference.name.clone(),
        detail: Some(
            reference
                .target_raw_path
                .clone()
                .unwrap_or_else(|| reference.definition_ref.clone()),
        ),
        kind: "reference".to_string(),
        range: reference.range,
        selection_range: reference.definition_ref_range.unwrap_or(reference.range),
        children: Vec::new(),
    }
}

fn tail(path: &str) -> &str {
    match path.rfind('/') {
        Some(at) => &path[at + 1..],
        None => path,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ecuc::scan_ecuc_values;

    const VALUES: &str = include_str!("../../../../src/test/fixtures/basic.arxml");

    #[test]
    fn symbols_follow_declaration_order() {
        let model = scan_ecuc_values(VALUES.to_string());
        let symbols = document_symbols(&model);
        assert!(!symbols.is_empty());
        assert_eq!(symbols[0].kind, "module");
        assert_eq!(
            symbols[0].detail.as_deref(),
            Some(model.modules[0].definition_ref.as_str())
        );
        assert!(!symbols[0].children.is_empty());
    }

    #[test]
    fn tail_keeps_the_last_segment() {
        assert_eq!(tail("/A/B/C"), "C");
        assert_eq!(tail("C"), "C");
    }
}
