use engine_core::codemap::mcp::{dispatch_tool, run_mcp_stdio};
use engine_core::freeze_guard;
use engine_core::json::Value;
use engine_core::policy::{dispatch_outcome, DispatchOutcome, SafetyDecision};
use engine_core::safety_net;
use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{self, Command, Stdio};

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

fn claude_home_dir() -> PathBuf {
    if let Ok(h) = env::var("CC_SETTINGS_HOME") {
        return PathBuf::from(h);
    }
    let home = env::var("HOME")
        .or_else(|_| env::var("USERPROFILE"))
        .unwrap_or_else(|_| ".".to_string());
    PathBuf::from(home).join(".claude")
}

fn delegate_to_bun(
    config: Option<&str>,
    script: &str,
    event: &str,
    allow: Option<&str>,
    raw_stdin: &str,
) -> ! {
    let bun = env::var("CC_BUN_BIN").unwrap_or_else(|_| "bun".to_string());
    let mut cmd = Command::new(&bun);
    cmd.arg("--no-env-file");
    if let Some(cfg) = config {
        cmd.arg(format!("--config={cfg}"));
    }
    cmd.arg(script).arg(event);
    if let Some(a) = allow {
        cmd.arg(format!("--safety-net-allow={a}"));
    }
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit());
    match cmd.spawn() {
        Ok(mut child) => {
            if let Some(mut stdin) = child.stdin.take() {
                if let Err(err) = stdin.write_all(raw_stdin.as_bytes()) {
                    let _ = child.wait();
                    println!(
                        "{}",
                        freeze_guard::format_block_json(&format!(
                            "[engine-core] failed to pass hook stdin to {bun}: {err}"
                        ))
                    );
                    process::exit(2);
                }
            }
            match child.wait().ok().and_then(|s| s.code()) {
                Some(code) => process::exit(code),
                None => {
                    println!(
                        "{}",
                        freeze_guard::format_block_json(
                            "[engine-core] delegated hook process terminated without exit code"
                        )
                    );
                    process::exit(2);
                }
            }
        }
        Err(err) => {
            println!(
                "{}",
                freeze_guard::format_block_json(&format!(
                    "[engine-core] failed to delegate hook to {bun}: {err}"
                ))
            );
            process::exit(2);
        }
    }
}

/// Commands no Bun handler blocks, asks about or comments on. The Bun safety net
/// owns every rule about what is dangerous, so commands that print file contents
/// (`head`, `tail`, `grep`, `rg`) stay out of this list.
fn is_fast_safe_bash(cmd: &str) -> bool {
    let trimmed = cmd.trim();
    if trimmed.is_empty() {
        return true;
    }
    if engine_core::simd::find_shell_meta(trimmed.as_bytes()).is_some() {
        return false;
    }
    let parts: Vec<&str> = trimmed.split_whitespace().collect();
    let Some(&prog) = parts.first() else {
        return true;
    };
    let rest = &parts[1..];
    match prog {
        "pwd" | "ls" | "true" | "false" | "which" | "whoami" | "uname" | "date" | "wc" => true,
        "git" => {
            let sub = rest.first().copied();
            matches!(
                sub,
                Some("status" | "diff" | "log" | "rev-parse" | "show" | "ls-files")
            ) && !rest[1..].iter().any(|a| {
                *a == "-c"
                    || *a == "--ext-diff"
                    || *a == "--textconv"
                    || *a == "--output"
                    || a.starts_with("--output=")
                    || a.starts_with("--exec")
            })
        }
        "bun" => {
            matches!(rest.first().copied(), Some("test" | "check"))
                || (rest.first().copied() == Some("run")
                    && matches!(rest.get(1).copied(), Some("typecheck" | "lint" | "test"))
                    && rest.len() == 2)
        }
        "cargo" => matches!(
            rest.first().copied(),
            Some("test" | "build" | "check" | "clippy" | "fmt")
        ) && !rest[1..].iter().any(|a| a.starts_with("--config")),
        _ => false,
    }
}

/// A path outside every test directory and test file name `test-protect.ts` knows.
fn is_fast_safe_edit_path(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    let mut parts = lower.split(['/', '\\']).rev();
    let name = parts.next().unwrap_or("");
    let is_test_name = name.contains(".test.")
        || name.contains(".spec.")
        || name.contains("_test.")
        || name.starts_with("test_");
    !(name.ends_with(".json")
        || name.ends_with(".toml")
        || is_test_name
        || parts.any(|dir| matches!(dir, "__tests__" | "tests" | "test" | "e2e")))
}

/// Whether `pre-edit-validate.ts` would stay silent: the path is a regular file, and
/// the old text is empty or occurs exactly once. Reading a pipe would hang.
fn edit_applies_once(path: &Path, old_string: &str) -> bool {
    if !path.is_file() {
        return false;
    }
    match fs::read_to_string(path) {
        Ok(content) => old_string.is_empty() || content.matches(old_string).count() == 1,
        Err(_) => false,
    }
}

/// Fast native PreToolUse dispatcher for hot Bash/Edit/Write paths.
/// Accepts either:
///   `engine-core dispatch PreToolUse` (standalone native mode)
///   `engine-core dispatch --config=<bunfig> <dispatch.ts> <Event> [--safety-net-allow=<ids>]`
///     (delegates complex/advisory cases to Bun so 100% of TS handlers keep working).
fn cmd_dispatch(args: &[String]) {
    let mut config: Option<String> = None;
    let mut script: Option<String> = None;
    let mut event: Option<String> = None;
    let mut allow: Option<String> = None;

    for a in args {
        if let Some(v) = a.strip_prefix("--config=") {
            config = Some(v.to_string());
        } else if let Some(v) = a.strip_prefix("--safety-net-allow=") {
            allow = Some(v.to_string());
        } else if a.ends_with(".ts") {
            script = Some(a.clone());
        } else if event.is_none() {
            event = Some(a.clone());
        }
    }

    let event_name = event.as_deref().unwrap_or("PreToolUse");
    let raw = read_stdin_all();
    let cwd = env::current_dir().unwrap_or_else(|_| ".".into());

    if event_name != "PreToolUse" {
        if let Some(sc) = script.as_deref() {
            delegate_to_bun(config.as_deref(), sc, event_name, allow.as_deref(), &raw);
        }
        return;
    }

    let parsed = engine_core::json::parse(&raw).ok();
    if parsed.is_none() {
        if let Some(sc) = script.as_deref() {
            delegate_to_bun(config.as_deref(), sc, event_name, allow.as_deref(), &raw);
        }
        println!(
            "{}",
            freeze_guard::format_block_json(
                "[Safety Net] Blocked: malformed JSON hook payload (fail-closed)."
            )
        );
        process::exit(2);
    }
    let tool_name = parsed
        .as_ref()
        .and_then(|v| v.get("tool_name").and_then(Value::as_str))
        .unwrap_or("");

    let mut block_reason: Option<String> = None;
    let mut needs_bun_fallback = false;

    let input_str = |key: &str| {
        parsed
            .as_ref()
            .and_then(|v| v.get("tool_input"))
            .and_then(|v| v.get(key))
            .and_then(Value::as_str)
    };
    let has_knowledge_index =
        || claude_home_dir().join("tmp").join("knowledge-index.json").exists();

    if tool_name == "Bash" {
        if script.is_some() {
            needs_bun_fallback = allow.is_some()
                || env::var("CC_SAFETY_TEST_CRASH").is_ok()
                || claude_home_dir().join("safety-net-overrides.json").exists()
                || !input_str("command").is_some_and(is_fast_safe_bash)
                || has_knowledge_index();
        } else {
            let verdict = safety_net::evaluate_hook_stdin(&raw);
            if verdict.decision == SafetyDecision::Block {
                block_reason = verdict.reason;
            }
        }
    } else if matches!(tool_name, "Edit" | "Write") {
        block_reason = freeze_guard::evaluate_hook_stdin(&raw, &cwd);
        if block_reason.is_none() && script.is_some() {
            let file_path = input_str("file_path").unwrap_or("");
            let edit_needs_check = || {
                tool_name == "Edit"
                    && !file_path.is_empty()
                    && !edit_applies_once(
                        &cwd.join(file_path),
                        input_str("old_string").unwrap_or(""),
                    )
            };
            needs_bun_fallback =
                !is_fast_safe_edit_path(file_path) || has_knowledge_index() || edit_needs_check();
        }
    } else if script.is_some() {
        needs_bun_fallback = true;
    }

    if dispatch_outcome(block_reason.is_some(), false, false, false, false)
        == DispatchOutcome::Block
    {
        let reason = block_reason.unwrap_or_else(|| "Blocked by Engine hook.".to_string());
        println!("{}", freeze_guard::format_block_json(&reason));
        process::exit(2);
    }

    if needs_bun_fallback {
        if let Some(sc) = script.as_deref() {
            delegate_to_bun(config.as_deref(), sc, event_name, allow.as_deref(), &raw);
        }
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
        "dispatch" => cmd_dispatch(&args[1..]),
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
