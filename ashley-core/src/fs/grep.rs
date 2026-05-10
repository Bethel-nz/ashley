// ashley-core/src/fs/grep.rs
use anyhow::Result;
use serde::Serialize;
use std::fs::File;
use std::io::{BufRead, BufReader};

#[derive(Serialize, Debug)]
pub struct GrepMatch {
    pub line_number: usize,
    pub line: String,
    pub context_before: Vec<String>,
    pub context_after: Vec<String>,
}

#[derive(Serialize, Debug)]
pub struct GrepResult {
    pub path: String,
    pub pattern: String,
    pub matches: Vec<GrepMatch>,
    pub total_matches: usize,
    pub truncated: bool,
}

/// Search inside a file for a regex pattern, returning matches with context.
pub fn grep_file(
    path: &str,
    pattern: &str,
    context_lines: usize,
    max_matches: usize,
    case_sensitive: bool,
) -> Result<GrepResult> {
    use regex::Regex;

    let file = File::open(path)?;
    let reader = BufReader::new(file);

    let mut all_lines: Vec<(usize, String)> = Vec::new();
    for (idx, line) in reader.lines().enumerate() {
        all_lines.push((idx + 1, line?));
    }

    let re = if case_sensitive {
        Regex::new(pattern)?
    } else {
        Regex::new(&format!("(?i){}", regex::escape(pattern)))?
    };

    let mut matches: Vec<GrepMatch> = Vec::new();
    for (i, (line_num, line)) in all_lines.iter().enumerate() {
        if re.is_match(line) {
            let start = i.saturating_sub(context_lines);
            let end = (i + context_lines + 1).min(all_lines.len());

            let ctx_before = all_lines[start..i].iter().map(|(_, l)| l.clone()).collect();
            let ctx_after = all_lines[i + 1..end]
                .iter()
                .map(|(_, l)| l.clone())
                .collect();

            matches.push(GrepMatch {
                line_number: *line_num,
                line: line.clone(),
                context_before: ctx_before,
                context_after: ctx_after,
            });

            if matches.len() >= max_matches {
                break;
            }
        }
    }

    let total_matches = matches.len();
    let truncated = total_matches >= max_matches;

    Ok(GrepResult {
        path: path.to_string(),
        pattern: pattern.to_string(),
        matches,
        total_matches,
        truncated,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    #[test]
    fn test_grep_finds_matches() {
        let dir = tempdir().unwrap();
        let file = dir.path().join("test.txt");
        fs::write(&file, "hello world\nfoo bar\nhello again\n").unwrap();

        let result = grep_file(file.to_str().unwrap(), "hello", 1, 10, false).unwrap();
        assert_eq!(result.total_matches, 2);
        assert_eq!(result.matches[0].line_number, 1);
        assert_eq!(result.matches[1].line_number, 3);
    }

    #[test]
    fn test_grep_case_insensitive() {
        let dir = tempdir().unwrap();
        let file = dir.path().join("test.txt");
        fs::write(&file, "Hello World\nHELLO\n").unwrap();

        let result = grep_file(file.to_str().unwrap(), "hello", 0, 10, false).unwrap();
        assert_eq!(result.total_matches, 2);
    }

    #[test]
    fn test_grep_case_sensitive() {
        let dir = tempdir().unwrap();
        let file = dir.path().join("test.txt");
        fs::write(&file, "Hello World\nhello\n").unwrap();

        let result = grep_file(file.to_str().unwrap(), "Hello", 0, 10, true).unwrap();
        assert_eq!(result.total_matches, 1);
        assert_eq!(result.matches[0].line_number, 1);
    }

    #[test]
    fn test_grep_context_lines() {
        let dir = tempdir().unwrap();
        let file = dir.path().join("test.txt");
        fs::write(&file, "line1\nline2\nline3\ntarget\nline5\nline6\n").unwrap();

        let result = grep_file(file.to_str().unwrap(), "target", 2, 10, false).unwrap();
        assert_eq!(result.total_matches, 1);
        assert_eq!(result.matches[0].context_before.len(), 2);
        assert_eq!(result.matches[0].context_after.len(), 2);
    }

    #[test]
    fn test_grep_max_matches_truncates() {
        let dir = tempdir().unwrap();
        let file = dir.path().join("test.txt");
        fs::write(&file, "match\nmatch\nmatch\n").unwrap();

        let result = grep_file(file.to_str().unwrap(), "match", 0, 2, false).unwrap();
        assert_eq!(result.total_matches, 2);
        assert!(result.truncated);
    }

    #[test]
    fn test_grep_no_matches() {
        let dir = tempdir().unwrap();
        let file = dir.path().join("test.txt");
        fs::write(&file, "foo bar\nbaz qux\n").unwrap();

        let result = grep_file(file.to_str().unwrap(), "missing", 0, 10, false).unwrap();
        assert_eq!(result.total_matches, 0);
        assert!(!result.truncated);
    }
}
