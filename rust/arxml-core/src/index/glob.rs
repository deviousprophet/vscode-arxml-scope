//! Workspace-relative exclude globs, the Rust port of
//! `src/core/index/glob.ts`.
//!
//! The supported syntax is deliberately small: `**` across segments, `*` and
//! `?` within a segment, and a trailing `/` for a directory prefix. Braces and
//! extglobs are not implemented, matching the TypeScript matcher.

use regex::Regex;

/// A compiled `arxmlScope.index.exclude` matcher.
#[derive(Clone, Debug, Default)]
pub struct ExcludeMatcher {
    patterns: Vec<Regex>,
}

impl ExcludeMatcher {
    /// Compiles every non-empty pattern. An empty matcher never excludes.
    pub fn compile(patterns: &[String]) -> Self {
        let patterns = patterns
            .iter()
            .map(|pattern| normalize(pattern).trim().to_string())
            .filter(|pattern| !pattern.is_empty())
            .map(|pattern| compile_pattern(&pattern))
            .collect();
        Self { patterns }
    }

    /// True when the workspace-relative path matches any exclude pattern.
    pub fn is_excluded(&self, relative_path: &str) -> bool {
        if self.patterns.is_empty() {
            return false;
        }
        let path = normalize(relative_path);
        let path = path.trim_start_matches('/');
        self.patterns.iter().any(|matcher| matcher.is_match(path))
    }
}

/// Compiles the exclude patterns into one matcher.
pub fn compile_excludes(patterns: &[String]) -> ExcludeMatcher {
    ExcludeMatcher::compile(patterns)
}

fn compile_pattern(pattern: &str) -> Regex {
    let trimmed = pattern.trim_start_matches('/');
    let source = if is_directory_prefix(trimmed) {
        compile_directory_prefix(trimmed)
    } else {
        compile_wildcard_pattern(trimmed)
    };
    Regex::new(&source).expect("generated exclude regex is valid")
}

/// A wildcard-free pattern with a trailing slash matches a directory and its contents.
fn is_directory_prefix(trimmed: &str) -> bool {
    !has_wildcard(trimmed) && trimmed.ends_with('/')
}

fn has_wildcard(value: &str) -> bool {
    value.contains('*') || value.contains('?')
}

fn compile_directory_prefix(trimmed: &str) -> String {
    format!("^{}(?:/|$)", escape_regex(&trimmed[..trimmed.len() - 1]))
}

fn compile_wildcard_pattern(trimmed: &str) -> String {
    format!("^{}$", wildcard_source(trimmed))
}

fn wildcard_source(pattern: &str) -> String {
    let characters: Vec<char> = pattern.chars().collect();
    let mut source = String::new();
    let mut at = 0;
    while at < characters.len() {
        let (step, next) = wildcard_step(&characters, at);
        source.push_str(&step);
        at = next + 1;
    }
    source
}

fn wildcard_step(pattern: &[char], at: usize) -> (String, usize) {
    let character = pattern[at];
    if character == '*' {
        return star_step(pattern, at);
    }
    let source = if character == '?' {
        "[^/]".to_string()
    } else {
        escape_regex(&character.to_string())
    };
    (source, at)
}

/// `**` spans segments, `*` stays within one.
fn star_step(pattern: &[char], at: usize) -> (String, usize) {
    if pattern.get(at + 1) != Some(&'*') {
        return ("[^/]*".to_string(), at);
    }
    if pattern.get(at + 2) == Some(&'/') {
        return ("(?:.*/)?".to_string(), at + 2);
    }
    (".*".to_string(), at + 1)
}

fn normalize(path: &str) -> String {
    path.replace('\\', "/")
}

fn escape_regex(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len());
    for character in value.chars() {
        if matches!(
            character,
            '.' | '*' | '+' | '?' | '^' | '$' | '{' | '}' | '(' | ')' | '|' | '[' | ']' | '\\'
        ) {
            escaped.push('\\');
        }
        escaped.push(character);
    }
    escaped
}

#[cfg(test)]
mod tests {
    use super::*;

    fn matcher(patterns: &[&str]) -> ExcludeMatcher {
        let patterns: Vec<String> = patterns.iter().map(|pattern| pattern.to_string()).collect();
        compile_excludes(&patterns)
    }

    #[test]
    fn empty_patterns_never_exclude() {
        let excludes = matcher(&[]);
        assert!(!excludes.is_excluded("src/values.arxml"));
        let excludes = matcher(&["", "   "]);
        assert!(!excludes.is_excluded("src/values.arxml"));
    }

    #[test]
    fn double_star_spans_segments() {
        let excludes = matcher(&["**/generated/**"]);
        assert!(excludes.is_excluded("generated/values.arxml"));
        assert!(excludes.is_excluded("src/generated/deep/values.arxml"));
        assert!(!excludes.is_excluded("src/values.arxml"));
    }

    #[test]
    fn single_star_stays_within_a_segment() {
        let excludes = matcher(&["src/*.arxml"]);
        assert!(excludes.is_excluded("src/values.arxml"));
        assert!(!excludes.is_excluded("src/deep/values.arxml"));
    }

    #[test]
    fn question_mark_matches_one_non_separator() {
        let excludes = matcher(&["a?c"]);
        assert!(excludes.is_excluded("abc"));
        assert!(!excludes.is_excluded("a/c"));
        assert!(!excludes.is_excluded("ac"));
    }

    #[test]
    fn a_trailing_slash_matches_a_directory_and_its_contents() {
        let excludes = matcher(&["build/"]);
        assert!(excludes.is_excluded("build"));
        assert!(excludes.is_excluded("build/values.arxml"));
        assert!(!excludes.is_excluded("builds/values.arxml"));
    }

    #[test]
    fn leading_slashes_and_backslashes_are_normalised() {
        let excludes = matcher(&["/root/*.arxml", "docs\\**"]);
        assert!(excludes.is_excluded("/root/a.arxml"));
        assert!(excludes.is_excluded("docs\\guide\\a.arxml"));
        assert!(!excludes.is_excluded("src/root/a.arxml"));
    }
}
