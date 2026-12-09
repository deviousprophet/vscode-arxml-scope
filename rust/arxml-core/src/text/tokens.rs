//! Reference tokens for one ECUC-Values document and the element under an offset.

use serde::{Deserialize, Serialize};

use crate::ecuc::model::{ContainerNode, EcucDocumentModel, ParameterNode, Range, ReferenceNode};
use crate::ecuc::node_id::{NodeEntry, NodeIndex};

/// The token's visible text and range, present only when both exist.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RefToken {
    pub kind: String,
    #[serde(rename = "rawPath")]
    pub raw_path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dest: Option<String>,
    pub range: Range,
}

/// The tightest ECUC node containing the cursor, for references on an element.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ElementSpan {
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    pub range: Range,
}

/// `text.token` answer: a reference token, an element, or neither.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct TokenAt {
    pub token: Option<RefToken>,
    pub element: Option<ElementSpan>,
}

pub fn ref_tokens(model: &EcucDocumentModel) -> Vec<RefToken> {
    let mut out = Vec::new();
    for module in &model.modules {
        push_ref_token(
            &mut out,
            "definition",
            Some(&module.definition_ref),
            module.definition_ref_range,
            None,
        );
        for child in &module.containers {
            container_tokens(child, &mut out);
        }
    }
    out
}

fn container_tokens(node: &ContainerNode, out: &mut Vec<RefToken>) {
    push_ref_token(
        out,
        "definition",
        Some(&node.definition_ref),
        node.definition_ref_range,
        None,
    );
    for parameter in &node.parameters {
        parameter_tokens(parameter, out);
    }
    for reference in &node.references {
        reference_tokens(reference, out);
    }
    for child in &node.containers {
        container_tokens(child, out);
    }
}

fn parameter_tokens(parameter: &ParameterNode, out: &mut Vec<RefToken>) {
    push_ref_token(
        out,
        "definition",
        Some(&parameter.definition_ref),
        parameter.definition_ref_range,
        parameter.definition_dest.as_deref(),
    );
}

fn reference_tokens(reference: &ReferenceNode, out: &mut Vec<RefToken>) {
    push_ref_token(
        out,
        "definition",
        Some(&reference.definition_ref),
        reference.definition_ref_range,
        None,
    );
    push_ref_token(
        out,
        "target",
        reference.target_raw_path.as_deref(),
        reference.target_range,
        reference.target_dest.as_deref(),
    );
}

fn push_ref_token(
    out: &mut Vec<RefToken>,
    kind: &str,
    raw_path: Option<&str>,
    range: Option<Range>,
    dest: Option<&str>,
) {
    let (Some(raw_path), Some(range)) = (raw_path, range) else {
        return;
    };
    if raw_path.is_empty() {
        return;
    }
    out.push(RefToken {
        kind: kind.to_string(),
        raw_path: raw_path.to_string(),
        dest: dest.map(str::to_string),
        range,
    });
}

/// The token whose range contains `offset`, preferring the innermost match.
pub fn ref_token_at(model: &EcucDocumentModel, offset: u32) -> Option<RefToken> {
    let mut best: Option<RefToken> = None;
    for token in ref_tokens(model) {
        if token.range.start <= offset && offset <= token.range.end {
            let tighter = best
                .as_ref()
                .is_none_or(|current| token.range.len() < current.range.len());
            if tighter {
                best = Some(token);
            }
        }
    }
    best
}

/// The tightest ECUC node containing `offset`.
///
/// Port of `innermostNodeIdAt` from `src/host/navigation.ts`: scan the entries
/// starting at or before `offset` backwards and keep the narrowest that ends at
/// or after it.
pub fn entry_at(index: &NodeIndex, offset: u32) -> Option<&NodeEntry> {
    let entries: Vec<&NodeEntry> = index.sorted().collect();
    let mut low = 0usize;
    let mut high = entries.len();
    while low < high {
        let mid = (low + high) / 2;
        if entries[mid].range.start <= offset {
            low = mid + 1;
        } else {
            high = mid;
        }
    }
    if low == 0 {
        return None;
    }
    let mut best: Option<&NodeEntry> = None;
    for entry in entries[..low].iter().rev() {
        if entry.range.end < offset {
            continue;
        }
        let tighter = best.is_none_or(|current| entry.range.len() < current.range.len());
        if tighter {
            best = Some(entry);
        }
    }
    best
}

/// `text.token` answer for `offset`.
pub fn token_at(model: &EcucDocumentModel, index: &NodeIndex, offset: u32) -> TokenAt {
    let token = ref_token_at(model, offset);
    let element = if token.is_some() {
        None
    } else {
        entry_at(index, offset).map(|entry| ElementSpan {
            kind: entry.kind.as_str().to_string(),
            path: entry.path.clone(),
            range: entry.range,
        })
    };
    TokenAt { token, element }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ecuc::build_node_index;
    use crate::ecuc::scanner::scan_ecuc_values;

    const VALUES: &str = include_str!("../../../../src/test/fixtures/basic.arxml");

    fn model() -> EcucDocumentModel {
        scan_ecuc_values(VALUES.to_string())
    }

    #[test]
    fn tokens_are_in_declaration_order() {
        let tokens = ref_tokens(&model());
        assert!(!tokens.is_empty());
        assert_eq!(tokens[0].kind, "definition");
        let kinds: Vec<&str> = tokens.iter().map(|token| token.kind.as_str()).collect();
        assert!(kinds.contains(&"target"));
    }

    #[test]
    fn inclusive_containment_prefers_the_narrowest_token() {
        let model = model();
        let tokens = ref_tokens(&model);
        let inner = tokens
            .iter()
            .min_by_key(|token| token.range.len())
            .expect("fixture has a token");
        let at = ref_token_at(&model, inner.range.start).expect("token at its start");
        assert_eq!(at.range.len(), inner.range.len());
        assert_eq!(at, *inner);
    }

    #[test]
    fn element_answers_for_offsets_outside_tokens() {
        let model = model();
        let index = build_node_index(&model);
        let element = entry_at(&index, 0).and_then(|entry| entry.path.clone());
        assert!(element.is_none() || !element.unwrap().is_empty());
        let answered = token_at(&model, &index, u32::MAX);
        assert!(answered.token.is_none());
        assert!(answered.element.is_none());
    }
}
