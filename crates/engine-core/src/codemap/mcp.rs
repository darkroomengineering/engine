//! Native stdio JSON-RPC 2.0 MCP server ("tldr") for the Rust + SIMD codemap engine.

use super::query::*;
use crate::json::{self, Value};
use std::collections::BTreeMap;
use std::io::{self, BufRead, Write};

const UNSUPPORTED: &[&str] = &[
    "semantic",
    "slice",
    "cfg",
    "dfg",
    "dead",
    "diagnostics",
    "search",
];

fn obj_schema(props: &[(&str, &str)]) -> Value {
    let mut pmap = BTreeMap::new();
    for &(k, t) in props {
        let mut tmap = BTreeMap::new();
        tmap.insert("type".into(), Value::String(t.into()));
        pmap.insert(k.into(), Value::Object(tmap));
    }
    let mut root = BTreeMap::new();
    root.insert("type".into(), Value::String("object".into()));
    root.insert("properties".into(), Value::Object(pmap));
    Value::Object(root)
}

fn tool_def(name: &str, description: &str, props: &[(&str, &str)]) -> Value {
    let mut m = BTreeMap::new();
    m.insert("name".into(), Value::String(name.into()));
    m.insert("description".into(), Value::String(description.into()));
    m.insert("inputSchema".into(), obj_schema(props));
    Value::Object(m)
}

fn tool_list() -> Value {
    let mut list = vec![
        tool_def(
            "structure",
            "List functions/classes/methods/interfaces/types/enums/exported vars per file.",
            &[("project", "string"), ("max_results", "number")],
        ),
        tool_def(
            "extract",
            "Full symbol structure of a single file.",
            &[("project", "string"), ("file", "string")],
        ),
        tool_def("tree", "List in-project source files.", &[("project", "string")]),
        tool_def(
            "arch",
            "Per-file export/import counts (architecture overview).",
            &[("project", "string")],
        ),
        tool_def(
            "imports",
            "Resolved imports of a file.",
            &[("project", "string"), ("file", "string")],
        ),
        tool_def(
            "importers",
            "Files that import a given file/module (reverse import lookup).",
            &[("project", "string"), ("module", "string")],
        ),
        tool_def(
            "calls",
            "Name-based call edges across the project.",
            &[("project", "string")],
        ),
        tool_def(
            "context",
            "Signature, doc, immediate callers and callees of a symbol.",
            &[("project", "string"), ("entry", "string")],
        ),
        tool_def(
            "impact",
            "All references to a symbol (who would break if it changed).",
            &[("project", "string"), ("function", "string")],
        ),
        tool_def(
            "change_impact",
            "Symbols changed in the git working tree and the files they affect.",
            &[("project", "string")],
        ),
        tool_def(
            "status",
            "Engine availability and project file count.",
            &[("project", "string")],
        ),
    ];
    for &u in UNSUPPORTED {
        list.push(tool_def(
            u,
            "Not implemented by the native TS engine — use the llm-tldr engine or grep.",
            &[("project", "string")],
        ));
    }
    let mut out = BTreeMap::new();
    out.insert("tools".into(), Value::Array(list));
    Value::Object(out)
}

fn str_arg<'a>(args: &'a Value, keys: &[&str]) -> Option<&'a str> {
    for &k in keys {
        if let Some(s) = args.get(k).and_then(Value::as_str) {
            if !s.is_empty() {
                return Some(s);
            }
        }
    }
    None
}

fn missing_arg(tool: &str, expected: &[&str]) -> Value {
    let mut m = BTreeMap::new();
    m.insert("error".into(), Value::String("missing-required-argument".into()));
    m.insert("tool".into(), Value::String(tool.into()));
    m.insert(
        "expected".into(),
        Value::Array(expected.iter().map(|s| Value::String((*s).into())).collect()),
    );
    m.insert(
        "reason".into(),
        Value::String(
            "No symbol argument was provided. An empty result would be indistinguishable from 'no references found'."
                .into(),
        ),
    );
    Value::Object(m)
}

pub fn dispatch_tool(name: &str, args: &Value, default_project: &str) -> Result<Value, String> {
    dispatch_tool_with_cache(name, args, default_project, None)
}

pub fn dispatch_tool_with_cache(
    name: &str,
    args: &Value,
    default_project: &str,
    mut cache: Option<&mut ProjectCache>,
) -> Result<Value, String> {
    let proj = str_arg(args, &["project"]).unwrap_or(default_project);
    let max_results = args
        .get("max_results")
        .and_then(|v| {
            v.as_i64()
                .map(|n| n.max(0) as usize)
                .or_else(|| v.as_str().and_then(|s| s.parse().ok()))
        })
        .unwrap_or(200);

    let res = match name {
        "structure" => {
            if let Some((p, total)) = cache.as_deref_mut().and_then(|c| c.get_if_cached(proj)) {
                query_structure_on(p, total, max_results)
            } else {
                query_structure(proj, max_results)
            }
        }
        "extract" => match str_arg(args, &["file"]) {
            Some(f) => query_extract(proj, f),
            None => missing_arg("extract", &["file"]),
        },
        "tree" => query_tree(proj),
        "arch" => match cache.as_deref_mut() {
            Some(c) => c
                .get_or_update(proj)
                .map(query_arch_on)
                .unwrap_or(Value::Null),
            None => query_arch(proj),
        },
        "imports" => match str_arg(args, &["file"]) {
            Some(f) => query_imports(proj, f),
            None => missing_arg("imports", &["file"]),
        },
        "importers" => match str_arg(args, &["module", "target", "file"]) {
            Some(t) => match cache.as_deref_mut() {
                Some(c) => c
                    .get_or_update(proj)
                    .map(|p| query_importers_on(p, t))
                    .unwrap_or(Value::Null),
                None => query_importers(proj, t),
            },
            None => missing_arg("importers", &["module", "target", "file"]),
        },
        "calls" => match cache.as_deref_mut() {
            Some(c) => c
                .get_or_update(proj)
                .map(query_calls_on)
                .unwrap_or(Value::Null),
            None => query_calls(proj),
        },
        "context" => match str_arg(args, &["entry", "name", "function"]) {
            Some(e) => match cache.as_deref_mut() {
                Some(c) => c
                    .get_or_update(proj)
                    .map(|p| query_context_on(p, e))
                    .unwrap_or(Value::Null),
                None => query_context(proj, e),
            },
            None => missing_arg("context", &["entry", "name", "function"]),
        },
        "impact" => match str_arg(args, &["function", "name", "entry"]) {
            Some(f) => match cache.as_deref_mut() {
                Some(c) => c
                    .get_or_update(proj)
                    .map(|p| query_impact_on(p, f))
                    .unwrap_or(Value::Null),
                None => query_impact(proj, f),
            },
            None => missing_arg("impact", &["function", "name", "entry"]),
        },
        "change_impact" | "change-impact" => match cache.as_deref_mut() {
            Some(c) => c
                .get_or_update(proj)
                .map(|p| query_change_impact_on(p, proj))
                .unwrap_or(Value::Null),
            None => query_change_impact(proj),
        },
        "status" => query_status(proj),
        _ if UNSUPPORTED.contains(&name) => {
            let mut m = BTreeMap::new();
            m.insert(
                "error".into(),
                Value::String("unsupported-by-native-engine".into()),
            );
            m.insert("tool".into(), Value::String(name.into()));
            m.insert(
                "reason".into(),
                Value::String(
                    "The native TS codemap engine does not implement this. Switch engines (CC_CODE_INTEL_ENGINE=llm-tldr) or use grep."
                        .into(),
                ),
            );
            Value::Object(m)
        }
        _ => return Err(format!("unknown tool: {name}")),
    };
    Ok(res)
}

fn text_result(payload: &Value) -> Value {
    let mut item = BTreeMap::new();
    item.insert("type".into(), Value::String("text".into()));
    item.insert("text".into(), Value::String(payload.to_json_string()));
    let mut out = BTreeMap::new();
    out.insert("content".into(), Value::Array(vec![Value::Object(item)]));
    Value::Object(out)
}

fn reply_ok(id: Value, result: Value) -> Value {
    let mut m = BTreeMap::new();
    m.insert("jsonrpc".into(), Value::String("2.0".into()));
    m.insert("id".into(), id);
    m.insert("result".into(), result);
    Value::Object(m)
}

fn reply_err(id: Value, code: i64, message: String) -> Value {
    let mut err = BTreeMap::new();
    err.insert("code".into(), Value::Number(code as f64));
    err.insert("message".into(), Value::String(message));
    let mut m = BTreeMap::new();
    m.insert("jsonrpc".into(), Value::String("2.0".into()));
    m.insert("id".into(), id);
    m.insert("error".into(), Value::Object(err));
    Value::Object(m)
}

pub fn run_mcp_stdio(default_project: &str) {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = io::BufWriter::new(stdout.lock());
    let mut cache = ProjectCache::new();

    for line in stdin.lock().lines().map_while(Result::ok) {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(msg) = json::parse(trimmed) else {
            continue;
        };
        let id = msg.get("id").cloned();
        let method = msg.get("method").and_then(Value::as_str).unwrap_or("");

        let response = match method {
            "initialize" => {
                let mut caps = BTreeMap::new();
                caps.insert("tools".into(), Value::Object(BTreeMap::new()));
                let mut info = BTreeMap::new();
                info.insert("name".into(), Value::String("tldr".into()));
                info.insert("version".into(), Value::String("0.2.0".into()));
                let mut res = BTreeMap::new();
                res.insert("protocolVersion".into(), Value::String("2024-11-05".into()));
                res.insert("capabilities".into(), Value::Object(caps));
                res.insert("serverInfo".into(), Value::Object(info));
                id.filter(|v| !matches!(v, Value::Null)).map(|i| reply_ok(i, Value::Object(res)))
            }
            "notifications/initialized" => None,
            "ping" => id
                .filter(|v| !matches!(v, Value::Null))
                .map(|i| reply_ok(i, Value::Object(BTreeMap::new()))),
            "tools/list" => id
                .filter(|v| !matches!(v, Value::Null))
                .map(|i| reply_ok(i, tool_list())),
            "tools/call" => id.filter(|v| !matches!(v, Value::Null)).map(|i| {
                let params = msg.get("params");
                let name = params
                    .and_then(|p| p.get("name"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let args = params
                    .and_then(|p| p.get("arguments"))
                    .cloned()
                    .unwrap_or_else(|| Value::Object(BTreeMap::new()));
                if name == "change-impact" {
                    return reply_err(i, -32602, format!("unknown tool: {name}"));
                }
                match dispatch_tool_with_cache(name, &args, default_project, Some(&mut cache)) {
                    Ok(Value::Null) => {
                        let mut u = BTreeMap::new();
                        u.insert("error".into(), Value::String("unavailable".into()));
                        u.insert(
                            "reason".into(),
                            Value::String("No TS/JS project files found.".into()),
                        );
                        reply_ok(i, text_result(&Value::Object(u)))
                    }
                    Ok(payload) => reply_ok(i, text_result(&payload)),
                    Err(e) => reply_err(i, -32602, e),
                }
            }),
            _ => id
                .filter(|v| !matches!(v, Value::Null))
                .map(|i| reply_err(i, -32601, format!("method not found: {method}"))),
        };

        if let Some(resp) = response {
            let _ = writeln!(out, "{}", resp.to_json_string());
            let _ = out.flush();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_dir(label: &str) -> PathBuf {
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let base = std::env::temp_dir();
        let pid = std::process::id();
        for _ in 0..1000 {
            let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            let dir = base.join(format!("codemap-mcptest-{label}-{pid}-{nanos}-{seq}"));
            match fs::create_dir(&dir) {
                Ok(()) => return dir,
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(e) => panic!("create temp dir: {e}"),
            }
        }
        panic!("could not allocate temp dir");
    }

    fn args_obj(pairs: &[(&str, &str)]) -> Value {
        let mut m = BTreeMap::new();
        for &(k, v) in pairs {
            m.insert(k.to_string(), Value::String(v.to_string()));
        }
        Value::Object(m)
    }

    #[test]
    fn dispatch_tool_with_cache_tracks_edits_additions_and_deletions() {
        let dir = make_temp_dir("mcp-cache");
        let dir_str = dir.to_string_lossy().to_string();
        fs::write(dir.join("a.ts"), "export function alpha() { return 1; }\n").unwrap();
        fs::write(
            dir.join("b.ts"),
            "import { alpha } from './a';\nexport function useA() { return alpha(); }\n",
        )
        .unwrap();

        let mut cache = ProjectCache::new();

        // Populate cache via context
        let ctx1 = dispatch_tool_with_cache(
            "context",
            &args_obj(&[("project", &dir_str), ("entry", "alpha")]),
            &dir_str,
            Some(&mut cache),
        )
        .unwrap();
        assert_eq!(ctx1.get("file").and_then(Value::as_str), Some("a.ts"));

        // Structure reuses cache when warm
        let st1 = dispatch_tool_with_cache(
            "structure",
            &args_obj(&[("project", &dir_str)]),
            &dir_str,
            Some(&mut cache),
        )
        .unwrap();
        assert_eq!(st1.get("files").and_then(Value::as_i64), Some(2));

        // Add c.ts importing a.ts -> importers immediately sees c.ts
        fs::write(
            dir.join("c.ts"),
            "import { alpha } from './a';\nexport function useC() { return alpha(); }\n",
        )
        .unwrap();
        let imp = dispatch_tool_with_cache(
            "importers",
            &args_obj(&[("project", &dir_str), ("module", "a.ts")]),
            &dir_str,
            Some(&mut cache),
        )
        .unwrap();
        let list: Vec<&str> = imp
            .get("importers")
            .and_then(Value::as_array)
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert_eq!(list, vec!["b.ts", "c.ts"]);

        // Edit a.ts -> impact sees updated line text
        fs::write(
            dir.join("a.ts"),
            "export function beta() { return 99; }\n",
        )
        .unwrap();
        let ctx_old = dispatch_tool_with_cache(
            "context",
            &args_obj(&[("project", &dir_str), ("entry", "alpha")]),
            &dir_str,
            Some(&mut cache),
        )
        .unwrap();
        assert!(matches!(ctx_old, Value::Null));
        let ctx_new = dispatch_tool_with_cache(
            "context",
            &args_obj(&[("project", &dir_str), ("entry", "beta")]),
            &dir_str,
            Some(&mut cache),
        )
        .unwrap();
        assert_eq!(ctx_new.get("file").and_then(Value::as_str), Some("a.ts"));

        // Delete c.ts -> arch drops c.ts
        fs::remove_file(dir.join("c.ts")).unwrap();
        let arch = dispatch_tool_with_cache(
            "arch",
            &args_obj(&[("project", &dir_str)]),
            &dir_str,
            Some(&mut cache),
        )
        .unwrap();
        let mods = arch.get("modules").and_then(Value::as_array).unwrap();
        assert_eq!(mods.len(), 2);

        let _ = fs::remove_dir_all(&dir);
    }
}
