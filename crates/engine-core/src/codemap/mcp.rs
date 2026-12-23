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
        "structure" => query_structure(proj, max_results),
        "extract" => match str_arg(args, &["file"]) {
            Some(f) => query_extract(proj, f),
            None => missing_arg("extract", &["file"]),
        },
        "tree" => query_tree(proj),
        "arch" => query_arch(proj),
        "imports" => match str_arg(args, &["file"]) {
            Some(f) => query_imports(proj, f),
            None => missing_arg("imports", &["file"]),
        },
        "importers" => match str_arg(args, &["module", "target", "file"]) {
            Some(t) => query_importers(proj, t),
            None => missing_arg("importers", &["module", "target", "file"]),
        },
        "calls" => query_calls(proj),
        "context" => match str_arg(args, &["entry", "name", "function"]) {
            Some(e) => query_context(proj, e),
            None => missing_arg("context", &["entry", "name", "function"]),
        },
        "impact" => match str_arg(args, &["function", "name", "entry"]) {
            Some(f) => query_impact(proj, f),
            None => missing_arg("impact", &["function", "name", "entry"]),
        },
        "change_impact" | "change-impact" => query_change_impact(proj),
        "status" => query_status(proj),
        _ if UNSUPPORTED.contains(&name) => {
            let mut m = BTreeMap::new();
            m.insert("error".into(), Value::String("unsupported-by-native-engine".into()));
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
                match dispatch_tool(name, &args, default_project) {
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
