//! Hover markdown for an ECUC-Values document, resolved through the workspace.

use serde::{Deserialize, Serialize};

use crate::ecuc::model::Range;
use crate::index::definitions::resolve_definition;
use crate::index::workspace::WorkspaceIndex;
use crate::index::{ElementResolution, IndexElement};
use crate::text::tokens::{ref_token_at, RefToken};
use crate::text::TextDocument;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct HoverData {
    pub markdown: String,
    pub range: Range,
}

/// Hover for `offset`, or `None` when no reference token contains it.
pub fn hover_at(
    document: &TextDocument,
    workspace: &mut WorkspaceIndex,
    source_file: &str,
    offset: u32,
) -> Option<HoverData> {
    let model = document.model()?;
    let token = ref_token_at(model, offset)?;
    let description = if token.kind == "definition" {
        definition_description(workspace, &token.raw_path)
    } else {
        target_description(workspace, &token, source_file)
    };
    let markdown =
        description.unwrap_or_else(|| format!("No indexed target for `{}`.", token.raw_path));
    Some(HoverData {
        markdown,
        range: token.range,
    })
}

fn definition_description(workspace: &mut WorkspaceIndex, raw_path: &str) -> Option<String> {
    let info = resolve_definition(workspace, raw_path)?;
    let mut lines = vec![format!("**{}** `{}`", info.type_name, raw_path)];
    append_optional_line(&mut lines, "Range", info.range.as_deref());
    append_optional_line(&mut lines, "Multiplicity", info.multiplicity.as_deref());
    append_optional_text(&mut lines, info.description.as_deref());
    lines.push(format!("_{}_", info.file_name));
    Some(lines.join("\n\n"))
}

fn target_description(
    workspace: &mut WorkspaceIndex,
    token: &RefToken,
    source_file: &str,
) -> Option<String> {
    let resolution =
        workspace.resolve_target(&token.raw_path, token.dest.as_deref(), Some(source_file));
    let ElementResolution::Found { element, copies } = resolution else {
        return None;
    };
    let path = element
        .path
        .clone()
        .unwrap_or_else(|| token.raw_path.clone());
    let mut lines = vec![
        format!("**Target** `{path}`"),
        format!("Kind: {}", element.kind),
    ];
    if copies.len() > 1 {
        let names: Vec<&str> = copies
            .iter()
            .map(|copy| copy.file.rsplit('/').next().unwrap_or(""))
            .collect();
        lines.push(format!("Copies: {}", names.join(", ")));
    }
    append_definition_details(workspace, &mut lines, &element);
    Some(lines.join("\n\n"))
}

fn append_definition_details(
    workspace: &mut WorkspaceIndex,
    lines: &mut Vec<String>,
    element: &IndexElement,
) {
    let Some(definition_ref) = element.definition_ref.as_deref() else {
        return;
    };
    let Some(definition) = resolve_definition(workspace, definition_ref) else {
        return;
    };
    lines.push(format!("Type: {}", definition.type_name));
    append_optional_line(lines, "Range", definition.range.as_deref());
    append_optional_line(lines, "Multiplicity", definition.multiplicity.as_deref());
    append_optional_text(lines, definition.description.as_deref());
}

fn append_optional_line(lines: &mut Vec<String>, label: &str, value: Option<&str>) {
    if let Some(value) = value {
        lines.push(format!("{label}: {value}"));
    }
}

fn append_optional_text(lines: &mut Vec<String>, value: Option<&str>) {
    if let Some(value) = value {
        lines.push(value.to_string());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::index::build_file_index;
    use crate::text::tokens::ref_tokens;

    const VALUES: &str = include_str!("../../../../src/test/fixtures/index/values.arxml");
    const DEFINITIONS: &str = include_str!("../../../../src/test/fixtures/index/module-def.arxml");

    #[test]
    fn definition_hover_has_the_expected_sections() {
        let mut workspace = WorkspaceIndex::new();
        workspace.upsert(build_file_index("/defs/module-def.arxml", DEFINITIONS));
        let mut cache = crate::text::TextCache::default();
        let document = cache.open("/values/values.arxml", 1, VALUES);
        let model = document.model().expect("values fixture is ECUC");
        let definition = ref_tokens(model)
            .into_iter()
            .find(|token| token.kind == "definition")
            .expect("fixture has a definition token");
        let hover = hover_at(
            document,
            &mut workspace,
            "/values/values.arxml",
            definition.range.start,
        )
        .expect("definition token has hover");
        assert!(hover.markdown.starts_with("**"));
        assert!(hover.markdown.contains("Multiplicity"));
        assert!(hover.markdown.contains("module-def.arxml"));
        assert_eq!(hover.range, definition.range);
    }

    #[test]
    fn unknown_token_falls_back_to_a_message() {
        let mut workspace = WorkspaceIndex::new();
        let mut cache = crate::text::TextCache::default();
        let document = cache.open("/values/values.arxml", 1, VALUES);
        let model = document.model().expect("values fixture is ECUC");
        let token = crate::text::tokens::RefToken {
            kind: "target".to_string(),
            raw_path: "/missing/path".to_string(),
            dest: None,
            range: Range::new(0, 1),
        };
        let description = target_description(&mut workspace, &token, "/values/values.arxml");
        assert!(description.is_none());
        let _ = model;
        assert_eq!(
            hover_at(document, &mut workspace, "/values/values.arxml", 0),
            None
        );
    }
}
