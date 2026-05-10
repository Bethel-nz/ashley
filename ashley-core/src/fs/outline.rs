// ashley-core/src/fs/outline.rs
use anyhow::Result;
use serde::Serialize;

#[derive(Serialize, Debug)]
pub struct OutlineItem {
    pub kind: String, // "function", "struct", "class", "interface", "import", "export"
    pub name: String,
    pub line: usize,
    pub signature: String,
}

#[derive(Serialize, Debug)]
pub struct OutlineResult {
    pub path: String,
    pub items: Vec<OutlineItem>,
    pub language: String,
}

/// Return a structural outline of a code file without bodies.
pub fn get_file_outline(path: &str) -> Result<OutlineResult> {
    let content = std::fs::read_to_string(path)?;
    let ext = std::path::Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("");

    let language = match ext {
        "rs" => "rust",
        "ts" | "tsx" | "js" | "jsx" => "typescript",
        "py" => "python",
        "go" => "go",
        "java" => "java",
        "cpp" | "cc" | "hpp" | "h" => "cpp",
        _ => "unknown",
    };

    let items = match language {
        "rust" => outline_rust(&content),
        "typescript" => outline_typescript(&content),
        "python" => outline_python(&content),
        "go" => outline_go(&content),
        _ => outline_generic(&content),
    };

    Ok(OutlineResult {
        path: path.to_string(),
        items,
        language: language.to_string(),
    })
}

fn outline_rust(content: &str) -> Vec<OutlineItem> {
    let mut items = Vec::new();
    let re_fn = regex::Regex::new(r"^\s*(pub\s+)?(?:async\s+)?fn\s+(\w+)\s*[<(]").unwrap();
    let re_struct = regex::Regex::new(r"^\s*(pub\s+)?struct\s+(\w+)").unwrap();
    let re_trait = regex::Regex::new(r"^\s*(pub\s+)?trait\s+(\w+)").unwrap();
    let re_impl = regex::Regex::new(r"^\s*impl\s+.*\s+for\s+(\w+)").unwrap();
    let re_mod = regex::Regex::new(r"^\s*(pub\s+)?mod\s+(\w+)").unwrap();

    for (i, line) in content.lines().enumerate() {
        let line_num = i + 1;
        if let Some(caps) = re_fn.captures(line) {
            items.push(OutlineItem {
                kind: "function".to_string(),
                name: caps[2].to_string(),
                line: line_num,
                signature: line.trim().to_string(),
            });
        } else if let Some(caps) = re_struct.captures(line) {
            items.push(OutlineItem {
                kind: "struct".to_string(),
                name: caps[2].to_string(),
                line: line_num,
                signature: line.trim().to_string(),
            });
        } else if let Some(caps) = re_trait.captures(line) {
            items.push(OutlineItem {
                kind: "trait".to_string(),
                name: caps[2].to_string(),
                line: line_num,
                signature: line.trim().to_string(),
            });
        } else if let Some(caps) = re_impl.captures(line) {
            items.push(OutlineItem {
                kind: "impl".to_string(),
                name: caps[1].to_string(),
                line: line_num,
                signature: line.trim().to_string(),
            });
        } else if let Some(caps) = re_mod.captures(line) {
            items.push(OutlineItem {
                kind: "module".to_string(),
                name: caps[2].to_string(),
                line: line_num,
                signature: line.trim().to_string(),
            });
        }
    }
    items
}

fn outline_typescript(content: &str) -> Vec<OutlineItem> {
    let mut items = Vec::new();
    let re_fn = regex::Regex::new(r"^\s*(export\s+)?(?:async\s+)?function\s+(\w+)\s*[(<]").unwrap();
    let re_arrow =
        regex::Regex::new(r"^\s*(export\s+)?const\s+(\w+)\s*=\s*(?:async\s+)?[(<]").unwrap();
    let re_class = regex::Regex::new(r"^\s*(export\s+)?class\s+(\w+)").unwrap();
    let re_interface = regex::Regex::new(r"^\s*(export\s+)?interface\s+(\w+)").unwrap();
    let re_type = regex::Regex::new(r"^\s*(export\s+)?type\s+(\w+)").unwrap();
    let re_import = regex::Regex::new(r#"^\s*import\s+.*\s+from\s+['"]"#).unwrap();

    for (i, line) in content.lines().enumerate() {
        let line_num = i + 1;
        if let Some(caps) = re_fn.captures(line) {
            items.push(OutlineItem {
                kind: "function".to_string(),
                name: caps[2].to_string(),
                line: line_num,
                signature: line.trim().to_string(),
            });
        } else if let Some(caps) = re_arrow.captures(line) {
            items.push(OutlineItem {
                kind: "function".to_string(),
                name: caps[2].to_string(),
                line: line_num,
                signature: line.trim().to_string(),
            });
        } else if let Some(caps) = re_class.captures(line) {
            items.push(OutlineItem {
                kind: "class".to_string(),
                name: caps[2].to_string(),
                line: line_num,
                signature: line.trim().to_string(),
            });
        } else if let Some(caps) = re_interface.captures(line) {
            items.push(OutlineItem {
                kind: "interface".to_string(),
                name: caps[2].to_string(),
                line: line_num,
                signature: line.trim().to_string(),
            });
        } else if let Some(caps) = re_type.captures(line) {
            items.push(OutlineItem {
                kind: "type".to_string(),
                name: caps[2].to_string(),
                line: line_num,
                signature: line.trim().to_string(),
            });
        } else if re_import.is_match(line) {
            items.push(OutlineItem {
                kind: "import".to_string(),
                name: line.trim().to_string(),
                line: line_num,
                signature: line.trim().to_string(),
            });
        }
    }
    items
}

fn outline_python(content: &str) -> Vec<OutlineItem> {
    let mut items = Vec::new();
    let re_def = regex::Regex::new(r"^\s*def\s+(\w+)\s*[(]").unwrap();
    let re_class = regex::Regex::new(r"^\s*class\s+(\w+)").unwrap();
    let re_import = regex::Regex::new(r"^\s*(?:from\s+\S+\s+)?import\s+").unwrap();

    for (i, line) in content.lines().enumerate() {
        let line_num = i + 1;
        if let Some(caps) = re_def.captures(line) {
            items.push(OutlineItem {
                kind: "function".to_string(),
                name: caps[1].to_string(),
                line: line_num,
                signature: line.trim().to_string(),
            });
        } else if let Some(caps) = re_class.captures(line) {
            items.push(OutlineItem {
                kind: "class".to_string(),
                name: caps[1].to_string(),
                line: line_num,
                signature: line.trim().to_string(),
            });
        } else if re_import.is_match(line) {
            items.push(OutlineItem {
                kind: "import".to_string(),
                name: line.trim().to_string(),
                line: line_num,
                signature: line.trim().to_string(),
            });
        }
    }
    items
}

fn outline_go(content: &str) -> Vec<OutlineItem> {
    let mut items = Vec::new();
    let re_fn = regex::Regex::new(r"^\s*func\s+(?:\([^)]+\)\s+)?(\w+)\s*[(]").unwrap();
    let re_struct = regex::Regex::new(r"^\s*type\s+(\w+)\s+struct").unwrap();
    let re_interface = regex::Regex::new(r"^\s*type\s+(\w+)\s+interface").unwrap();

    for (i, line) in content.lines().enumerate() {
        let line_num = i + 1;
        if let Some(caps) = re_fn.captures(line) {
            items.push(OutlineItem {
                kind: "function".to_string(),
                name: caps[1].to_string(),
                line: line_num,
                signature: line.trim().to_string(),
            });
        } else if let Some(caps) = re_struct.captures(line) {
            items.push(OutlineItem {
                kind: "struct".to_string(),
                name: caps[1].to_string(),
                line: line_num,
                signature: line.trim().to_string(),
            });
        } else if let Some(caps) = re_interface.captures(line) {
            items.push(OutlineItem {
                kind: "interface".to_string(),
                name: caps[1].to_string(),
                line: line_num,
                signature: line.trim().to_string(),
            });
        }
    }
    items
}

fn outline_generic(content: &str) -> Vec<OutlineItem> {
    // Fallback: just capture lines that look like definitions
    let mut items = Vec::new();
    let re = regex::Regex::new(
        r"^\s*(?:pub\s+)?(?:fn|function|def|class|struct|interface|type)\s+(\w+)",
    )
    .unwrap();

    for (i, line) in content.lines().enumerate() {
        if let Some(caps) = re.captures(line) {
            items.push(OutlineItem {
                kind: "definition".to_string(),
                name: caps[1].to_string(),
                line: i + 1,
                signature: line.trim().to_string(),
            });
        }
    }
    items
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    #[test]
    fn test_outline_rust() {
        let dir = tempdir().unwrap();
        let file = dir.path().join("test.rs");
        fs::write(
            &file,
            r#"
pub fn hello() {}
fn private() {}
struct Foo { bar: i32 }
pub trait AsyncTrait {}
mod nested {}
"#,
        )
        .unwrap();

        let result = get_file_outline(file.to_str().unwrap()).unwrap();
        assert_eq!(result.language, "rust");
        assert_eq!(result.items.len(), 5);
        assert_eq!(result.items[0].kind, "function");
        assert_eq!(result.items[0].name, "hello");
        assert_eq!(result.items[2].kind, "struct");
        assert_eq!(result.items[2].name, "Foo");
    }

    #[test]
    fn test_outline_typescript() {
        let dir = tempdir().unwrap();
        let file = dir.path().join("test.ts");
        fs::write(
            &file,
            r#"
import { foo } from "bar";
function greet(name: string) {}
export class MyClass {}
interface Config {}
const handler = async () => {}
"#,
        )
        .unwrap();

        let result = get_file_outline(file.to_str().unwrap()).unwrap();
        assert_eq!(result.language, "typescript");
        let kinds: Vec<_> = result.items.iter().map(|i| i.kind.as_str()).collect();
        assert!(kinds.contains(&"import"));
        assert!(kinds.contains(&"function"));
        assert!(kinds.contains(&"class"));
        assert!(kinds.contains(&"interface"));
    }

    #[test]
    fn test_outline_python() {
        let dir = tempdir().unwrap();
        let file = dir.path().join("test.py");
        fs::write(
            &file,
            r#"
import os
from typing import List

def hello():
    pass

class MyClass:
    def method(self):
        pass
"#,
        )
        .unwrap();

        let result = get_file_outline(file.to_str().unwrap()).unwrap();
        assert_eq!(result.language, "python");
        let names: Vec<_> = result.items.iter().map(|i| i.name.as_str()).collect();
        assert!(names.contains(&"hello"));
        assert!(names.contains(&"MyClass"));
        // Should capture imports too
        let import_items: Vec<_> = result.items.iter().filter(|i| i.kind == "import").collect();
        assert_eq!(import_items.len(), 2);
    }

    #[test]
    fn test_outline_go() {
        let dir = tempdir().unwrap();
        let file = dir.path().join("test.go");
        fs::write(
            &file,
            r#"
package main

func main() {}
func (r *Receiver) Method() {}
type Person struct {}
type Reader interface {}
"#,
        )
        .unwrap();

        let result = get_file_outline(file.to_str().unwrap()).unwrap();
        assert_eq!(result.language, "go");
        let names: Vec<_> = result.items.iter().map(|i| i.name.as_str()).collect();
        assert!(names.contains(&"main"));
        assert!(names.contains(&"Method"));
        assert!(names.contains(&"Person"));
        assert!(names.contains(&"Reader"));
    }

    #[test]
    fn test_outline_empty_file() {
        let dir = tempdir().unwrap();
        let file = dir.path().join("empty.rs");
        fs::write(&file, "").unwrap();

        let result = get_file_outline(file.to_str().unwrap()).unwrap();
        assert!(result.items.is_empty());
    }

    #[test]
    fn test_outline_unknown_extension() {
        let dir = tempdir().unwrap();
        let file = dir.path().join("test.xyz");
        fs::write(&file, "function foo() {}\n").unwrap();

        let result = get_file_outline(file.to_str().unwrap()).unwrap();
        assert_eq!(result.language, "unknown");
        assert_eq!(result.items.len(), 1);
        assert_eq!(result.items[0].name, "foo");
    }
}
