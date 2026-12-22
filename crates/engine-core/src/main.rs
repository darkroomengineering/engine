use engine_core::codemap::mcp::{dispatch_tool, run_mcp_stdio};
use engine_core::freeze_guard;
use engine_core::json::Value;
use engine_core::policy::{dispatch_outcome, DispatchOutcome, SafetyDecision};
use engine_core::safety_net;
use std::collections::BTreeMap;
use std::env;
use std::io::{self, Read};
use std::process;

fn read_stdin_all() -> String {
    let mut buf = String::new();
    let _ = io::stdin().read_to_string(&mut buf);
    buf
}

fn parse_cli_flags(args: &[String]) -> (Vec<String>, BTreeMap<String, String>) {
    let mut pos = Vec::new();
    let mut flags = BTreeMap::new();
    let mut i = 0;
    while i < args.len() {
        let a = &args[i];
        if let Some(key) = a.strip_prefix("--") {
            if let Some(next) = args.get(i + 1) {
                if !next.starts_with("--") {
                    flags.insert(key.to_string(), next.clone());
                    i += 2;
                    continue;
                }
            }
            flags.insert(key.to_string(), "true".to_string());
            i += 1;
        } else {
            pos.push(a.clone());
            i += 1;
        }
    }
    (pos, flags)
}

fn cmd_codemap(args: &[String]) {
    let (pos, flags) = parse_cli_flags(args);
    let verb = pos.first().map(String::as_str).unwrap_or("status");
    let first_arg = pos.get(1).cloned().unwrap_or_default();
    let project = flags
        .get("project")
        .cloned()
        .unwrap_or_else(|| ".".to_string());

    let mut map = BTreeMap::new();
    map.insert("project".into(), Value::String(project.clone()));
    if let Some(m) = flags.get("max_results").or_else(|| flags.get("max")) {
        map.insert("max_results".into(), Value::String(m.clone()));
    }
    match verb {
        "extract" | "imports" => {
            let f = flags.get("file").cloned().unwrap_or(first_arg);
            if !f.is_empty() {
                map.insert("file".into(), Value::String(f));
            }
        }
        "importers" => {
            if let Some(v) = flags.get("module") {
                map.insert("module".into(), Value::String(v.clone()));
            }
            if let Some(v) = flags.get("target") {
                map.insert("target".into(), Value::String(v.clone()));
            }
            if !first_arg.is_empty() {
                map.insert("file".into(), Value::String(first_arg));
            }
        }
        "context" => {
            if let Some(v) = flags.get("entry") {
                map.insert("entry".into(), Value::String(v.clone()));
            }
            if let Some(v) = flags.get("name") {
                map.insert("name".into(), Value::String(v.clone()));
            }
            let f = flags.get("function").cloned().unwrap_or(first_arg);
            if !f.is_empty() {
                map.insert("function".into(), Value::String(f));
            }
        }
        "impact" => {
            if let Some(v) = flags.get("function") {
                map.insert("function".into(), Value::String(v.clone()));
            }
            if let Some(v) = flags.get("name") {
                map.insert("name".into(), Value::String(v.clone()));
            }
            let e = flags.get("entry").cloned().unwrap_or(first_arg);
            if !e.is_empty() {
                map.insert("entry".into(), Value::String(e));
            }
        }
        _ => {}
    }

    let result = match dispatch_tool(verb, &Value::Object(map), &project) {
        Ok(v) => v,
        Err(e) => {
            let mut m = BTreeMap::new();
            m.insert("error".into(), Value::String(e));
            Value::Object(m)
        }
    };
    println!("{}", result.to_json_string());
}

fn cmd_safety_net() {
    let raw = read_stdin_all();
    let verdict = safety_net::evaluate_hook_stdin(&raw);
    if verdict.decision == SafetyDecision::Block {
        let reason = verdict
            .reason
            .unwrap_or_else(|| "[Safety Net] Blocked command.".to_string());
        println!("{}", freeze_guard::format_block_json(&reason));
        process::exit(2);
    }
}

fn cmd_freeze_guard() {
    let raw = read_stdin_all();
    let cwd = env::current_dir().unwrap_or_else(|_| ".".into());
    if let Some(reason) = freeze_guard::evaluate_hook_stdin(&raw, &cwd) {
        println!("{}", freeze_guard::format_block_json(&reason));
        process::exit(2);
    }
}

/// Fast native PreToolUse dispatcher for hot Bash/Edit/Write paths.
fn cmd_dispatch(event: &str) {
    let raw = read_stdin_all();
    let cwd = env::current_dir().unwrap_or_else(|_| ".".into());
    if event != "PreToolUse" {
        return;
    }
    let tool_name = engine_core::json::parse(&raw)
        .ok()
        .and_then(|v| v.get("tool_name").and_then(Value::as_str).map(String::from))
        .unwrap_or_default();

    let mut block_reason: Option<String> = None;
    if tool_name == "Bash" {
        let verdict = safety_net::evaluate_hook_stdin(&raw);
        if verdict.decision == SafetyDecision::Block {
            block_reason = verdict.reason;
        }
    } else if matches!(tool_name.as_str(), "Edit" | "Write") {
        block_reason = freeze_guard::evaluate_hook_stdin(&raw, &cwd);
    }

    if dispatch_outcome(block_reason.is_some(), false, false, false, false)
        == DispatchOutcome::Block
    {
        let reason = block_reason.unwrap_or_else(|| "Blocked by Engine hook.".to_string());
        println!("{}", freeze_guard::format_block_json(&reason));
        process::exit(2);
    }
}

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    let sub = args.first().map(String::as_str).unwrap_or("--help");
    match sub {
        "codemap" => cmd_codemap(&args[1..]),
        "mcp" => {
            let (_, flags) = parse_cli_flags(&args[1..]);
            let proj = flags
                .get("project")
                .map(String::as_str)
                .unwrap_or(".");
            run_mcp_stdio(proj);
        }
        "safety-net" => cmd_safety_net(),
        "freeze-guard" => cmd_freeze_guard(),
        "dispatch" => {
            let event = args.get(1).map(String::as_str).unwrap_or("PreToolUse");
            cmd_dispatch(event);
        }
        "--version" | "version" => {
            println!("engine-core {}", env!("CARGO_PKG_VERSION"));
        }
        _ => {
            eprintln!(
                "Usage: engine-core <codemap|mcp|safety-net|freeze-guard|dispatch|version> [args]"
            );
            process::exit(if sub == "--help" || sub == "-h" { 0 } else { 1 });
        }
    }
}
