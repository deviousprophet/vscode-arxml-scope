//! Reproducible benchmark for the Rust workspace index.
//!
//! Run the release-size case with `cargo bench -p arxml-core --bench index_bench`
//! (or `npm run benchmark:index`). `-- --smoke` runs the small workspace only,
//! for a fast compile-and-run check.
//!
//! Each line on stdout is one JSON record. `retained` is the live Rust heap
//! over the baseline, measured with the counting allocator below, after the
//! source text has been dropped.

use std::alloc::{GlobalAlloc, Layout, System};
use std::fmt::Write as _;
use std::hint::black_box;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Instant;

use arxml_core::index::{build_file_index, FileIndex, WorkspaceIndex};

struct Counting;

static LIVE: AtomicUsize = AtomicUsize::new(0);
static PEAK: AtomicUsize = AtomicUsize::new(0);

fn add_live(bytes: usize) {
    let live = LIVE.fetch_add(bytes, Ordering::Relaxed) + bytes;
    let mut peak = PEAK.load(Ordering::Relaxed);
    while live > peak {
        match PEAK.compare_exchange_weak(peak, live, Ordering::Relaxed, Ordering::Relaxed) {
            Ok(_) => break,
            Err(actual) => peak = actual,
        }
    }
}

fn sub_live(bytes: usize) {
    LIVE.fetch_sub(bytes, Ordering::Relaxed);
}

unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let pointer = unsafe { System.alloc(layout) };
        if !pointer.is_null() {
            add_live(layout.size());
        }
        pointer
    }

    unsafe fn dealloc(&self, pointer: *mut u8, layout: Layout) {
        sub_live(layout.size());
        unsafe { System.dealloc(pointer, layout) }
    }

    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        let pointer = unsafe { System.alloc_zeroed(layout) };
        if !pointer.is_null() {
            add_live(layout.size());
        }
        pointer
    }

    unsafe fn realloc(&self, pointer: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        let next = unsafe { System.realloc(pointer, layout, new_size) };
        if !next.is_null() {
            if new_size >= layout.size() {
                add_live(new_size - layout.size());
            } else {
                sub_live(layout.size() - new_size);
            }
        }
        next
    }
}

#[global_allocator]
static ALLOCATOR: Counting = Counting;

struct Shape {
    name: &'static str,
    files: usize,
    containers: usize,
    parameters: usize,
    query_iterations: usize,
    update_iterations: usize,
}

const SMALL: Shape = Shape {
    name: "small",
    files: 4,
    containers: 48,
    parameters: 20,
    query_iterations: 500,
    update_iterations: 20,
};

const LARGE: Shape = Shape {
    name: "large",
    files: 40,
    containers: 160,
    parameters: 35,
    query_iterations: 200,
    update_iterations: 20,
};

fn indent(depth: usize) -> String {
    "  ".repeat(depth)
}

fn generate_workspace(shape: &Shape) -> Vec<(String, String)> {
    let mut files = Vec::with_capacity(shape.files + 1);
    files.push(("mem://definitions.arxml".to_string(), definitions_text()));
    for file in 0..shape.files {
        files.push((
            format!("mem://module{file}.arxml"),
            module_text(shape, file),
        ));
    }
    files
}

fn module_text(shape: &Shape, file: usize) -> String {
    let next = (file + 1) % shape.files;
    let mut text = String::with_capacity(shape.containers * shape.parameters * 240);
    text.push_str("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n");
    text.push_str("<AUTOSAR xmlns=\"http://autosar.org/schema/r4.0\">\n");
    text.push_str("  <AR-PACKAGES>\n    <AR-PACKAGE>\n");
    text.push_str("      <SHORT-NAME>SyntheticPkg</SHORT-NAME>\n      <ELEMENTS>\n");
    text.push_str("        <ECUC-MODULE-CONFIGURATION-VALUES>\n");
    let _ = writeln!(text, "{}<SHORT-NAME>Module{file}</SHORT-NAME>", indent(5));
    text.push_str("          <DEFINITION-REF DEST=\"ECUC-MODULE-DEF\">/SyntheticPkg/ModuleDef</DEFINITION-REF>\n");
    text.push_str("          <CONTAINERS>\n");
    for container in 0..shape.containers {
        let path = format!("/SyntheticPkg/ModuleDef/Container{container}");
        let _ = writeln!(text, "{}<ECUC-CONTAINER-VALUE>", indent(6));
        let _ = writeln!(
            text,
            "{}<SHORT-NAME>Container{container}</SHORT-NAME>",
            indent(7)
        );
        let _ = writeln!(
            text,
            "{}<DEFINITION-REF DEST=\"ECUC-PARAM-CONF-CONTAINER-DEF\">{path}</DEFINITION-REF>",
            indent(7)
        );
        text.push_str(&format!("{}<PARAMETER-VALUES>\n", indent(7)));
        for parameter in 0..shape.parameters {
            let value = container * 13 + parameter;
            let _ = writeln!(text, "{}<ECUC-NUMERICAL-PARAM-VALUE>", indent(8));
            let _ = writeln!(
                text,
                "{}<DEFINITION-REF DEST=\"ECUC-INTEGER-PARAM-DEF\">{path}/Parameter{parameter}</DEFINITION-REF>",
                indent(9)
            );
            let _ = writeln!(text, "{}<VALUE>{value}</VALUE>", indent(9));
            let _ = writeln!(text, "{}</ECUC-NUMERICAL-PARAM-VALUE>", indent(8));
        }
        text.push_str(&format!("{}</PARAMETER-VALUES>\n", indent(7)));
        let _ = writeln!(text, "{}<REFERENCE-VALUES>", indent(7));
        let _ = writeln!(text, "{}<ECUC-REFERENCE-VALUE>", indent(8));
        let _ = writeln!(
            text,
            "{}<DEFINITION-REF DEST=\"ECUC-REFERENCE-DEF\">{path}/Reference</DEFINITION-REF>",
            indent(9)
        );
        let _ = writeln!(
            text,
            "{}<VALUE-REF DEST=\"ECUC-CONTAINER-VALUE\">/SyntheticPkg/Module{next}/Container{container}</VALUE-REF>",
            indent(9)
        );
        let _ = writeln!(text, "{}</ECUC-REFERENCE-VALUE>", indent(8));
        let _ = writeln!(text, "{}</REFERENCE-VALUES>", indent(7));
        let _ = writeln!(text, "{}</ECUC-CONTAINER-VALUE>", indent(6));
    }
    text.push_str("          </CONTAINERS>\n");
    text.push_str("        </ECUC-MODULE-CONFIGURATION-VALUES>\n");
    text.push_str("      </ELEMENTS>\n    </AR-PACKAGE>\n  </AR-PACKAGES>\n</AUTOSAR>\n");
    text
}

fn definitions_text() -> String {
    let mut text = String::new();
    text.push_str("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n");
    text.push_str("<AUTOSAR xmlns=\"http://autosar.org/schema/r4.0\">\n");
    text.push_str("  <AR-PACKAGES>\n    <AR-PACKAGE>\n");
    text.push_str("      <SHORT-NAME>SyntheticPkg</SHORT-NAME>\n      <ELEMENTS>\n");
    text.push_str("        <ECUC-MODULE-DEF>\n          <SHORT-NAME>ModuleDef</SHORT-NAME>\n");
    text.push_str("          <CONTAINERS>\n");
    for container in 0..4 {
        text.push_str("            <ECUC-PARAM-CONF-CONTAINER-DEF>\n");
        let _ = writeln!(
            text,
            "{}<SHORT-NAME>Container{container}</SHORT-NAME>",
            indent(7)
        );
        text.push_str("              <PARAMETERS>\n");
        for parameter in 0..4 {
            text.push_str("                <ECUC-INTEGER-PARAM-DEF>\n");
            let _ = writeln!(
                text,
                "{}<SHORT-NAME>Parameter{parameter}</SHORT-NAME>",
                indent(9)
            );
            text.push_str("                </ECUC-INTEGER-PARAM-DEF>\n");
        }
        text.push_str("              </PARAMETERS>\n");
        text.push_str("              <REFERENCES>\n");
        text.push_str("                <ECUC-REFERENCE-DEF>\n");
        text.push_str("                  <SHORT-NAME>Reference</SHORT-NAME>\n");
        text.push_str("                </ECUC-REFERENCE-DEF>\n");
        text.push_str("              </REFERENCES>\n");
        text.push_str("            </ECUC-PARAM-CONF-CONTAINER-DEF>\n");
    }
    text.push_str("          </CONTAINERS>\n        </ECUC-MODULE-DEF>\n");
    text.push_str("      </ELEMENTS>\n    </AR-PACKAGE>\n  </AR-PACKAGES>\n</AUTOSAR>\n");
    text
}

fn changed_value(text: &str) -> String {
    text.replacen("<VALUE>0</VALUE>", "<VALUE>999999</VALUE>", 1)
}

fn median_ms(samples: &mut [f64]) -> f64 {
    samples.sort_by(|left, right| left.total_cmp(right));
    samples[samples.len() / 2]
}

fn bench_ms(iterations: usize, mut action: impl FnMut()) -> f64 {
    for _ in 0..2 {
        action();
    }
    let mut samples = Vec::with_capacity(iterations);
    for _ in 0..iterations {
        let started = Instant::now();
        action();
        samples.push(started.elapsed().as_secs_f64() * 1000.0);
    }
    median_ms(&mut samples)
}

fn run(shape: &Shape) {
    let baseline = LIVE.load(Ordering::Relaxed);
    PEAK.store(baseline, Ordering::Relaxed);

    let files = generate_workspace(shape);
    let source_bytes: usize = files.iter().map(|(_, text)| text.len()).sum();
    let source_mib = source_bytes as f64 / (1024.0 * 1024.0);

    // Build: parse every file, aggregate the workspace, and build the lookups
    // the first query needs. This is the number compared with the release
    // target for a 54 MiB workspace.
    let mut parsed: Vec<FileIndex> = Vec::with_capacity(files.len());
    let parse_started = Instant::now();
    for (uri, text) in &files {
        parsed.push(build_file_index(uri, text));
    }
    let parse_ms = parse_started.elapsed().as_secs_f64() * 1000.0;

    let mut index = WorkspaceIndex::new();
    let aggregate_started = Instant::now();
    index.replace_all(parsed);
    let aggregate_ms = aggregate_started.elapsed().as_secs_f64() * 1000.0;

    let hot_path = "/SyntheticPkg/Module0/Container0".to_string();
    let miss_path = "/SyntheticPkg/Module0/Missing".to_string();
    let lookups_started = Instant::now();
    let element_hit = index.element(&hot_path).is_some();
    let element_miss = index.element(&miss_path).is_none();
    let definition_hit = index
        .definition_entry("/SyntheticPkg/ModuleDef/Container0")
        .is_some();
    let lookups_ms = lookups_started.elapsed().as_secs_f64() * 1000.0;
    let build_ms = parse_ms + aggregate_ms + lookups_ms;

    let stats = index.stats();
    let target_build_ms = if shape.name == "large" { 400.0 } else { 0.0 };
    println!(
        "{{\"_type\":\"index-build\",\"workspace\":\"{}\",\"files\":{},\"sourceMiB\":{:.2},\"elements\":{},\"references\":{},\"definitions\":{},\"parseMs\":{:.2},\"aggregateMs\":{:.2},\"lookupsMs\":{:.2},\"buildMs\":{:.2},\"targetMs\":{:.1},\"status\":\"{}\"}}",
        shape.name,
        stats.files,
        source_mib,
        stats.elements,
        stats.references,
        stats.definitions,
        parse_ms,
        aggregate_ms,
        lookups_ms,
        build_ms,
        target_build_ms,
        if target_build_ms == 0.0 || build_ms <= target_build_ms {
            "ok"
        } else {
            "over-target"
        }
    );

    // Query: a path hit, a path miss, a definition lookup, a reverse lookup and
    // one reference resolution, all after the lookups are warm.
    let element_ms = bench_ms(shape.query_iterations, || {
        black_box(index.element(&hot_path).is_some());
    });
    let miss_ms = bench_ms(shape.query_iterations, || {
        black_box(index.element(&miss_path).is_none());
    });
    let definition_ms = bench_ms(shape.query_iterations, || {
        black_box(
            index
                .definition_entry("/SyntheticPkg/ModuleDef/Container0")
                .is_some(),
        );
    });

    let target_path = String::from("/SyntheticPkg/Module1/Container0");
    let target = index
        .element(&target_path)
        .cloned()
        .expect("fixture container is indexed");
    let cold_references_started = Instant::now();
    let cold_references = index.references_for(&target);
    let cold_references_ms = cold_references_started.elapsed().as_secs_f64() * 1000.0;
    let references_ms = bench_ms(shape.query_iterations, || {
        black_box(index.references_for(&target).len());
    });

    let reference = index
        .file("mem://module0.arxml")
        .and_then(|file| file.references.first())
        .cloned()
        .expect("fixture reference is indexed");
    let resolve_ms = bench_ms(shape.query_iterations, || {
        black_box(index.resolve_reference(&reference));
    });

    println!(
        "{{\"_type\":\"index-query\",\"workspace\":\"{}\",\"iterations\":{},\"elementMs\":{:.4},\"missMs\":{:.4},\"definitionMs\":{:.4},\"referencesColdMs\":{:.2},\"referencesMs\":{:.4},\"resolveMs\":{:.4},\"referenceCount\":{},\"referenceMapBuilds\":{}}}",
        shape.name,
        shape.query_iterations,
        element_ms,
        miss_ms,
        definition_ms,
        cold_references_ms,
        references_ms,
        resolve_ms,
        cold_references.len(),
        index.reference_map_build_count()
    );

    // Update: one file save rebuilds that file and upserts it into the warm
    // workspace, the incremental path a text edit takes.
    let update_text = changed_value(&files[1].1);
    let update_ms = bench_ms(shape.update_iterations, || {
        let file = build_file_index("mem://module0.arxml", &update_text);
        index.upsert(file);
    });
    println!(
        "{{\"_type\":\"index-update\",\"workspace\":\"{}\",\"iterations\":{},\"updateMs\":{:.4},\"referenceMapBuilds\":{},\"status\":\"ok\"}}",
        shape.name,
        shape.update_iterations,
        update_ms,
        index.reference_map_build_count()
    );

    let peak_bytes = PEAK.load(Ordering::Relaxed).saturating_sub(baseline);
    println!(
        "{{\"_type\":\"index-memory\",\"workspace\":\"{}\",\"peakMiB\":{:.2},\"liveMiB\":{:.2}}}",
        shape.name,
        peak_bytes as f64 / (1024.0 * 1024.0),
        LIVE.load(Ordering::Relaxed).saturating_sub(baseline) as f64 / (1024.0 * 1024.0)
    );

    assert!(
        element_hit && element_miss && definition_hit,
        "fixture lookups failed"
    );
    assert!(
        !cold_references.is_empty(),
        "fixture has no reverse references"
    );
    assert_eq!(stats.files, files.len());

    drop(files);
    drop(update_text);

    let retained = LIVE.load(Ordering::Relaxed).saturating_sub(baseline);
    let retained_mib = retained as f64 / (1024.0 * 1024.0);
    let target_retained_mib = if shape.name == "large" { 36.0 } else { 0.0 };
    println!(
        "{{\"_type\":\"index-retained\",\"workspace\":\"{}\",\"retainedMiB\":{:.2},\"targetMiB\":{:.1},\"status\":\"{}\"}}",
        shape.name,
        retained_mib,
        target_retained_mib,
        if target_retained_mib == 0.0 || retained_mib <= target_retained_mib {
            "ok"
        } else {
            "over-target"
        }
    );
    drop(index);
}

fn main() {
    let smoke = std::env::args().any(|argument| argument == "--smoke");
    if smoke {
        run(&SMALL);
        println!("{{\"_type\":\"index-bench\",\"mode\":\"smoke\",\"status\":\"ok\"}}");
        return;
    }
    run(&SMALL);
    run(&LARGE);
    println!("{{\"_type\":\"index-bench\",\"mode\":\"release\",\"status\":\"ok\"}}");
}
