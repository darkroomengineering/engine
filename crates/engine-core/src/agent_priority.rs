//! Conservative native pre-gate for `src/hooks/agent-priority.ts`.
//!
//! `config/40-hooks.json` wires `agent-priority.ts cap` onto a broad `if:` glob
//! (`Bash(bun *)`, `Bash(cargo *)`, `Bash(env *)`, etc.) that matches many
//! lightweight commands (`bun --version`, `bun fmt`, `bun run lint`,
//! `bun test --watch`, `cargo fmt`, `env FOO=bar ls`). This module mirrors
//! `isHeavyInvocation` / `isHeavyCommand` in Rust and exits 0 in ~2 ms whenever
//! a command is provably non-heavy, delegating to Bun `agent-priority.ts` for
//! any heavy build/test invocation or complex shell syntax.

use crate::json::{self, Value};
use std::env;

fn basename(executable: &str) -> &str {
    executable.rsplit('/').next().unwrap_or(executable)
}

fn is_watch_flag(arg: &str) -> bool {
    matches!(arg, "--watch" | "-w" | "--watchAll")
}

fn is_watch_tool(word: &str) -> bool {
    matches!(word, "tsc" | "vitest" | "jest" | "next" | "vite" | "cargo")
}

fn is_standalone_heavy(word: &str) -> bool {
    matches!(
        word,
        "vitest"
            | "jest"
            | "tsc"
            | "xcodebuild"
            | "gradle"
            | "gradlew"
            | "apps-check.sh"
            | "cargo-clippy"
            | "cargo-nextest"
    )
}

fn is_cargo_heavy(sub: &str) -> bool {
    matches!(sub, "build" | "test" | "clippy" | "check" | "run" | "nextest")
}

fn is_dotnet_heavy(sub: &str) -> bool {
    matches!(
        sub,
        "build" | "test" | "run" | "publish" | "pack" | "msbuild" | "vstest"
    )
}

fn is_bun_value_option(arg: &str) -> bool {
    matches!(arg, "--filter" | "-F" | "--cwd" | "--config" | "-c")
}

fn bun_operand_index(args: &[&str], start: usize) -> usize {
    let mut index = start;
    while let Some(&arg) = args.get(index) {
        if !arg.starts_with('-') {
            break;
        }
        if arg == "--" {
            return index + 1;
        }
        if is_watch_flag(arg) {
            break;
        }
        index += if is_bun_value_option(arg) { 2 } else { 1 };
    }
    index
}

fn shell_script_index(args: &[&str]) -> Option<usize> {
    let mut index = 0;
    while let Some(&arg) = args.get(index) {
        if arg == "--" {
            return Some(index + 1);
        }
        if arg == "-c"
            || (arg.starts_with('-')
                && arg.len() > 1
                && arg[1..].bytes().all(|b| b.is_ascii_alphabetic())
                && arg[1..].contains('c'))
        {
            return None;
        }
        if arg == "-o" || arg == "+o" {
            index += 2;
            continue;
        }
        if arg.starts_with('-') || arg.starts_with('+') {
            index += 1;
            continue;
        }
        return Some(index);
    }
    None
}

fn is_playwright_cli_js(entry: &str) -> bool {
    entry == "playwright/cli.js"
        || entry == "playwright-core/cli.js"
        || entry.ends_with("/playwright/cli.js")
        || entry.ends_with("/playwright-core/cli.js")
}

fn strip_js_ext(entry: &str) -> &str {
    entry
        .strip_suffix(".cjs")
        .or_else(|| entry.strip_suffix(".mjs"))
        .or_else(|| entry.strip_suffix(".js"))
        .unwrap_or(entry)
}

fn is_heavy_invocation(executable: &str, args: &[&str]) -> bool {
    let word = basename(executable);
    let operands = if word == "bun" {
        let idx = bun_operand_index(args, 0).min(args.len());
        &args[idx..]
    } else {
        args
    };
    let first = operands.first().copied();
    if is_watch_tool(word) && operands.iter().any(|a| is_watch_flag(a)) {
        return false;
    }
    if word == "vitest" && matches!(first, Some("watch" | "dev")) {
        return false;
    }
    if is_standalone_heavy(word) {
        return !matches!(first, Some("--help" | "--version"));
    }
    match word {
        "next" | "vite" | "swift" => return first == Some("build"),
        "playwright" => return first == Some("test"),
        "cargo" => {
            let sub = if first.is_some_and(|f| f.starts_with('+')) {
                operands.get(1).copied()
            } else {
                first
            };
            return sub.is_some_and(is_cargo_heavy);
        }
        "dotnet" => return first.is_some_and(is_dotnet_heavy),
        "bun" => {
            if matches!(first, Some("test" | "check")) {
                return !operands.iter().any(|a| is_watch_flag(a));
            }
            if first == Some("run") {
                let idx = bun_operand_index(operands, 1);
                let script = operands.get(idx).copied();
                return matches!(script, Some("build" | "test" | "typecheck"))
                    && !operands
                        .get(idx + 1..)
                        .unwrap_or(&[])
                        .iter()
                        .any(|a| is_watch_flag(a));
            }
        }
        _ => {}
    }

    if matches!(word, "bash" | "sh" | "zsh") {
        if let Some(script_idx) = shell_script_index(args) {
            if let Some(&script) = args.get(script_idx) {
                if basename(script) == "apps-check.sh" {
                    return is_heavy_invocation(script, &args[script_idx + 1..]);
                }
            }
        }
    }

    let launcher_args = if word == "bun" && first == Some("x") {
        operands.get(1..).unwrap_or(&[])
    } else {
        operands
    };
    if matches!(word, "bun" | "bunx" | "npx" | "node") {
        let rest = if launcher_args.first().copied() == Some("--bun") {
            &launcher_args[1..]
        } else {
            launcher_args
        };
        if let Some(&entry) = rest.first() {
            if !entry.starts_with('-') {
                let script = if is_playwright_cli_js(entry) {
                    "playwright"
                } else {
                    strip_js_ext(entry)
                };
                let name = basename(script);
                if !matches!(name, "bun" | "bunx" | "npx" | "node") {
                    return is_heavy_invocation(script, &rest[1..]);
                }
            }
        }
    }

    false
}

fn is_env_assignment(tok: &str) -> bool {
    let Some((name, _)) = tok.split_once('=') else {
        return false;
    };
    let mut bytes = name.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    (first.is_ascii_alphabetic() || first == b'_')
        && bytes.all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

/// Unwrap leading `KEY=VAL` assignments and `env [opts] [KEY=VAL]...` prefixes,
/// matching `parseShellCommand` in `src/lib/hook-command.ts`. Returns `None` if
/// an unfamiliar `env` option appears (conservatively delegating to Bun).
fn unwrap_command<'a>(tokens: &'a [&'a str]) -> Option<(&'a str, &'a [&'a str])> {
    let mut i = 0;
    while let Some(&tok) = tokens.get(i) {
        if is_env_assignment(tok) {
            i += 1;
            continue;
        }
        break;
    }
    let Some(&head) = tokens.get(i) else {
        return Some(("", &[]));
    };
    if basename(head) == "env" {
        i += 1;
        while let Some(&tok) = tokens.get(i) {
            if tok == "--" {
                i += 1;
                break;
            }
            if matches!(tok, "-i" | "-0" | "--ignore-environment" | "-") {
                i += 1;
                continue;
            }
            if matches!(tok, "-u" | "-C" | "--unset" | "--chdir") {
                i += 2;
                continue;
            }
            if tok.starts_with('-') {
                // Unknown env flag (e.g. `-S`) -> delegate to Bun.
                return None;
            }
            if is_env_assignment(tok) {
                i += 1;
                continue;
            }
            break;
        }
        let Some(&cmd) = tokens.get(i) else {
            return Some(("", &[]));
        };
        return Some((cmd, &tokens[i + 1..]));
    }
    Some((head, &tokens[i + 1..]))
}

/// Conservative check: returns `true` ONLY when `command` is provably non-heavy
/// (so `agent-priority.ts cap` is guaranteed to exit 0 immediately without
/// scanning processes or waiting for a build slot).
pub fn is_definitely_non_heavy_command(command: &str) -> bool {
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return true;
    }
    // Reject any quoting, escapes, expansions, subshells, redirects, comments, or newlines
    // so we never diverge from `scanShell`/`parseShellCommand`.
    if trimmed.bytes().any(|b| {
        matches!(
            b,
            b'\''
                | b'"'
                | b'\\'
                | b'$'
                | b'`'
                | b'('
                | b')'
                | b'{'
                | b'}'
                | b'<'
                | b'>'
                | b'#'
                | b'\n'
                | b'\r'
        )
    }) {
        return false;
    }

    // Split on simple shell command/pipe separators (`&&`, `||`, `;`, `|`, `&`).
    for stage in trimmed.split([';', '|', '&']) {
        let tokens: Vec<&str> = stage.split_whitespace().collect();
        if tokens.is_empty() {
            continue;
        }
        let Some((word, args)) = unwrap_command(&tokens) else {
            return false;
        };
        if word.is_empty() {
            continue;
        }
        // `sh -c ...` / `bash -c ...` or `timeout`/`nice`/`nohup` wrappers -> delegate to Bun.
        let base = basename(word);
        if matches!(base, "timeout" | "nice" | "nohup" | "exec" | "command" | "sudo") {
            return false;
        }
        if matches!(base, "bash" | "sh" | "zsh") && shell_script_index(args).is_none() {
            return false;
        }
        if is_heavy_invocation(word, args) {
            return false;
        }
    }
    true
}

/// Returns `true` when `agent-priority <action>` is guaranteed to be a silent
/// exit-0 no-op (no priority change and no build-slot wait).
pub fn is_fast_noop(action: &str, raw_stdin: &str) -> bool {
    if env::var("CC_AGENT_PRIORITY").is_ok_and(|v| v == "normal") {
        return true;
    }
    if !(cfg!(target_os = "macos") || cfg!(target_os = "linux")) {
        return true;
    }
    match action {
        "cap" => {
            let Ok(parsed) = json::parse(raw_stdin) else {
                // `readToolInput` returns `{}` on invalid JSON, so `command` is undefined -> exit 0.
                return true;
            };
            let Some(cmd) = parsed
                .get("tool_input")
                .and_then(|v| v.get("command"))
                .and_then(Value::as_str)
            else {
                return true;
            };
            is_definitely_non_heavy_command(cmd)
        }
        "priority" => false,
        _ => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn non_heavy_commands_exit_fast() {
        for cmd in [
            "",
            "git status -sb",
            "bun --version",
            "bun fmt",
            "bun run lint",
            "bun test --watch",
            "bun test -w",
            "bun run typecheck --watch",
            "tsc --noEmit --watch",
            "vitest watch",
            "vitest dev",
            "tsc --version",
            "tsc --help",
            "cargo fmt",
            "cargo --version",
            "env FOO=bar ls -la",
            "FOO=1 bun run format:check",
            "bun run lint && git status",
            "swift --version",
            "next dev",
            "vite dev",
        ] {
            assert!(
                is_definitely_non_heavy_command(cmd),
                "expected non-heavy: {cmd}"
            );
        }
    }

    #[test]
    fn heavy_and_complex_commands_delegate() {
        for cmd in [
            "bun test",
            "bun check",
            "bun run typecheck",
            "bun run build",
            "bun run test",
            "bun --filter web run build",
            "bunx tsc --noEmit",
            "npx vitest run",
            "cargo test",
            "cargo +nightly build --release",
            "cargo clippy",
            "xcodebuild -scheme App",
            "swift build",
            "next build",
            "vite build",
            "playwright test",
            "node node_modules/playwright/cli.js test",
            "bash scripts/apps-check.sh",
            "env CI=1 bun test",
            "git status && bun test",
            "sh -c 'bun test'",
            "bun -e 'console.log(1)'",
            "nice bun test",
        ] {
            assert!(
                !is_definitely_non_heavy_command(cmd),
                "expected delegation for: {cmd}"
            );
        }
    }
}
