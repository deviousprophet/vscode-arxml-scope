//! Document links for an ECUC-Values document, resolved through the workspace.

use serde::{Deserialize, Serialize};

use crate::ecuc::model::Range;
use crate::index::workspace::WorkspaceIndex;
use crate::index::ElementResolution;
use crate::text::tokens::{ref_tokens, RefToken};
use crate::text::TextDocument;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct LinkTarget {
    pub file: String,
    pub range: Range,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct LinkSpan {
    pub range: Range,
    pub target: LinkTarget,
    pub tooltip: String,
}

/// Every resolvable reference token in `source_file`, in declaration order.
pub fn link_spans(
    document: &TextDocument,
    workspace: &mut WorkspaceIndex,
    source_file: &str,
) -> Vec<LinkSpan> {
    let Some(model) = document.model() else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for token in ref_tokens(model) {
        let Some(target) = target_for(workspace, &token, source_file) else {
            continue;
        };
        out.push(LinkSpan {
            range: token.range,
            target,
            tooltip: token.raw_path.clone(),
        });
    }
    out
}

fn target_for(
    workspace: &mut WorkspaceIndex,
    token: &RefToken,
    source_file: &str,
) -> Option<LinkTarget> {
    if token.kind == "definition" {
        return definition_target(workspace, &token.raw_path);
    }
    match workspace.resolve_target(&token.raw_path, token.dest.as_deref(), Some(source_file)) {
        ElementResolution::Found { element, copies } if copies.len() == 1 => Some(LinkTarget {
            file: element.file.clone(),
            range: element.range,
        }),
        _ => None,
    }
}

fn definition_target(workspace: &mut WorkspaceIndex, raw_path: &str) -> Option<LinkTarget> {
    workspace
        .definition_entry(raw_path)
        .map(|definition| LinkTarget {
            file: definition.file.clone(),
            range: definition.range,
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::index::build_file_index;
    use crate::text::TextDocument;

    const VALUES: &str = include_str!("../../../../src/test/fixtures/index/values.arxml");
    const DEFINITIONS: &str = include_str!("../../../../src/test/fixtures/index/module-def.arxml");

    fn workspace() -> WorkspaceIndex {
        let mut workspace = WorkspaceIndex::new();
        workspace.upsert(build_file_index("/defs/module-def.arxml", DEFINITIONS));
        workspace
    }

    fn document(cache: &mut crate::text::TextCache) -> &TextDocument {
        cache.open("/values/values.arxml", 1, VALUES)
    }

    #[test]
    fn definition_links_resolve_through_the_index() {
        let mut workspace = workspace();
        let mut cache = crate::text::TextCache::default();
        let links = link_spans(document(&mut cache), &mut workspace, "/values/values.arxml");
        assert!(!links.is_empty());
        assert!(links.iter().all(|link| !link.tooltip.is_empty()));
        assert!(links.iter().all(|link| !link.target.file.is_empty()));
    }
}
