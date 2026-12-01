//! Builds a workspace-index projection from the parsed model.
//!
//! The projection has the `FileIndex` shape the TypeScript index uses, but it is derived from the
//! open document's model: no XML is read or scanned again. `contentHash`, `uuid` and `lineStarts`
//! are omitted; the index treats them as unknown.

use std::collections::HashMap;

use serde_json::{json, Map, Value};

use super::model::{ContainerNode, EcucDocumentModel, ParameterNode, Range, ReferenceNode};

/// One `FileIndex`-shaped value for an open document.
pub fn project(model: &EcucDocumentModel, file: &str) -> Value {
    let mut paths: HashMap<(u32, u32), &str> = HashMap::new();
    for (path, range) in model.path_index.entries() {
        paths
            .entry((range.start, range.end))
            .or_insert(path.as_str());
    }

    let mut elements = Vec::new();
    let mut references = Vec::new();
    for module in &model.modules {
        let module_path = path_of(&paths, module.range);
        let mut item = base("module", file, module.range);
        set(&mut item, "path", module_path);
        set(&mut item, "definitionRef", Some(&module.definition_ref));
        set(&mut item, "shortName", Some(&module.short_name));
        set(&mut item, "syscond", module.suffixes.syscond.as_deref());
        elements.push(Value::Object(item));
        walk(
            &module.containers,
            module_path,
            &paths,
            file,
            &mut elements,
            &mut references,
        );
    }

    let packages = model
        .packages
        .iter()
        .map(|package| format!("/{}", package.path.join("/")))
        .collect::<Vec<_>>();

    let mut root = Map::new();
    root.insert("uri".into(), Value::String(file.to_string()));
    root.insert(
        "packages".into(),
        Value::Array(packages.into_iter().map(Value::String).collect()),
    );
    root.insert("elements".into(), Value::Array(elements));
    root.insert("references".into(), Value::Array(references));
    root.insert("definitions".into(), Value::Array(Vec::new()));
    Value::Object(root)
}

fn walk(
    containers: &[ContainerNode],
    parent: Option<&str>,
    paths: &HashMap<(u32, u32), &str>,
    file: &str,
    elements: &mut Vec<Value>,
    references: &mut Vec<Value>,
) {
    for container in containers {
        let path = path_of(paths, container.range).or(parent);
        let mut item = base("container", file, container.range);
        set(&mut item, "path", path);
        set(&mut item, "definitionRef", Some(&container.definition_ref));
        set(&mut item, "shortName", Some(&container.short_name));
        set(&mut item, "syscond", container.suffixes.syscond.as_deref());
        elements.push(Value::Object(item));

        for parameter in &container.parameters {
            parameters(parameter, path, file, elements);
        }
        for reference in &container.references {
            reference_value(reference, path, file, references);
        }
        walk(
            &container.containers,
            path,
            paths,
            file,
            elements,
            references,
        );
    }
}

fn parameters(
    parameter: &ParameterNode,
    source: Option<&str>,
    file: &str,
    elements: &mut Vec<Value>,
) {
    let mut item = base("parameter", file, parameter.range);
    set(&mut item, "sourcePath", source);
    set(&mut item, "definitionRef", Some(&parameter.definition_ref));
    set(
        &mut item,
        "definitionDest",
        parameter.definition_dest.as_deref(),
    );
    set(&mut item, "shortName", Some(&parameter.name));
    set(&mut item, "value", parameter.display_value.as_deref());
    set(&mut item, "syscond", parameter.suffixes.syscond.as_deref());
    elements.push(Value::Object(item));
}

fn reference_value(
    reference: &ReferenceNode,
    source: Option<&str>,
    file: &str,
    references: &mut Vec<Value>,
) {
    let mut item = base("reference", file, reference.range);
    set(&mut item, "sourcePath", source);
    set(&mut item, "definitionRef", Some(&reference.definition_ref));
    set(&mut item, "shortName", Some(&reference.name));
    set(
        &mut item,
        "targetRawPath",
        reference.target_raw_path.as_deref(),
    );
    set(&mut item, "targetDest", reference.target_dest.as_deref());
    set(&mut item, "syscond", reference.suffixes.syscond.as_deref());
    item.insert(
        "contextPaths".into(),
        Value::Array(
            reference
                .context_paths
                .iter()
                .cloned()
                .map(Value::String)
                .collect(),
        ),
    );
    references.push(Value::Object(item));
}

fn base(kind: &str, file: &str, range: Range) -> Map<String, Value> {
    let mut map = Map::new();
    map.insert("kind".into(), Value::String(kind.to_string()));
    map.insert("file".into(), Value::String(file.to_string()));
    map.insert(
        "range".into(),
        json!({"start": range.start, "end": range.end}),
    );
    map
}

fn set(map: &mut Map<String, Value>, key: &str, value: Option<&str>) {
    if let Some(value) = value {
        map.insert(key.to_string(), Value::String(value.to_string()));
    }
}

fn path_of<'a>(paths: &'a HashMap<(u32, u32), &'a str>, range: Range) -> Option<&'a str> {
    paths.get(&(range.start, range.end)).copied()
}
