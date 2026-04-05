/// Escapes a string for safe embedding inside an AQL double-quoted string literal.
/// Order matters: `\` must be escaped before `"` to avoid double-escaping.
pub(crate) fn aql_escape(s: &str) -> String {
    s.replace('\\', r#"\\"#)
     .replace('"',  r#"\""#)
     .replace('\n', r#"\n"#)
     .replace('\r', r#"\r"#)
     .replace('\t', r#"\t"#)
}
