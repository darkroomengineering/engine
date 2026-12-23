//! SIMD-accelerated shell tokenizer and fast-path destructive command guard.
//! Uses `policy::safety_net_decision` as its total decision kernel.

use crate::json::{self, Value};
use crate::policy::{safety_net_decision, SafetyDecision};
use crate::simd::{find_shell_meta, memchr};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Segment {
    pub tokens: Vec<String>,
}

/// Split a shell command line into command segments (`;`, `&&`, `||`, `|`, `\n`, `&`),
/// respecting single quotes, double quotes, and backslash escapes, using SIMD to
/// skip spans free of shell metacharacters.
pub fn split_segments(cmd: &str) -> Vec<Segment> {
    let bytes = cmd.as_bytes();
    let mut segments = Vec::new();
    let mut tokens: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut has_token = false;
    let mut i = 0;

    while i < bytes.len() {
        let b = bytes[i];
        match b {
            b' ' | b'\t' | b'\r' => {
                if has_token {
                    tokens.push(std::mem::take(&mut cur));
                    has_token = false;
                }
                i += 1;
            }
            b';' | b'\n' => {
                if has_token {
                    tokens.push(std::mem::take(&mut cur));
                    has_token = false;
                }
                if !tokens.is_empty() {
                    segments.push(Segment {
                        tokens: std::mem::take(&mut tokens),
                    });
                }
                i += 1;
            }
            b'|' | b'&' => {
                if has_token {
                    tokens.push(std::mem::take(&mut cur));
                    has_token = false;
                }
                if !tokens.is_empty() {
                    segments.push(Segment {
                        tokens: std::mem::take(&mut tokens),
                    });
                }
                if i + 1 < bytes.len() && bytes[i + 1] == b {
                    i += 2;
                } else {
                    i += 1;
                }
            }
            b'\'' => {
                has_token = true;
                i += 1;
                if let Some(rel) = memchr(b'\'', &bytes[i..]) {
                    cur.push_str(&cmd[i..i + rel]);
                    i += rel + 1;
                } else {
                    cur.push_str(&cmd[i..]);
                    i = bytes.len();
                }
            }
            b'"' => {
                has_token = true;
                i += 1;
                while i < bytes.len() {
                    if bytes[i] == b'\\' && i + 1 < bytes.len() {
                        cur.push(bytes[i + 1] as char);
                        i += 2;
                    } else if bytes[i] == b'"' {
                        i += 1;
                        break;
                    } else {
                        cur.push(bytes[i] as char);
                        i += 1;
                    }
                }
            }
            b'\\' => {
                has_token = true;
                if i + 1 < bytes.len() {
                    cur.push(bytes[i + 1] as char);
                    i += 2;
                } else {
                    i += 1;
                }
            }
            _ => {
                has_token = true;
                let start = i;
                // Jump via SIMD to the next metacharacter or scan whitespace in that slice.
                let limit = find_shell_meta(&bytes[start..])
                    .map(|rel| start + rel)
                    .unwrap_or(bytes.len());
                let mut end = start;
                while end < limit && !matches!(bytes[end], b' ' | b'\t' | b'\r') {
                    end += 1;
                }
                if end == start {
                    // Metacharacter like `(`, `)`, `<`, `>`, `$`, `` ` ``
                    cur.push(bytes[i] as char);
                    i += 1;
                } else {
                    cur.push_str(&cmd[start..end]);
                    i = end;
                }
            }
        }
    }
    if has_token {
        tokens.push(cur);
    }
    if !tokens.is_empty() {
        segments.push(Segment { tokens });
    }
    segments
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Verdict {
    pub decision: SafetyDecision,
    pub reason: Option<String>,
}

/// Evaluate a shell command against the core destructive command rules.
pub fn evaluate_command(cmd: &str) -> Verdict {
    let trimmed = cmd.trim();
    if trimmed.is_empty() {
        return Verdict {
            decision: safety_net_decision(false, false, false, false, false),
            reason: None,
        };
    }

    for seg in split_segments(trimmed) {
        let mut idx = 0;
        // Skip leading env assignments (FOO=bar) and wrapper commands (sudo, env, command, time).
        while idx < seg.tokens.len() {
            let t = seg.tokens[idx].as_str();
            if t.contains('=') && !t.starts_with('-') && !t.starts_with('/') {
                idx += 1;
                continue;
            }
            if matches!(t, "sudo" | "env" | "command" | "time" | "noglob") {
                idx += 1;
                while idx < seg.tokens.len() && seg.tokens[idx].starts_with('-') {
                    idx += 1;
                }
                continue;
            }
            break;
        }
        let args = &seg.tokens[idx..];
        if args.is_empty() {
            continue;
        }
        let prog = args[0]
            .rsplit('/')
            .next()
            .unwrap_or(args[0].as_str());

        if let Some(reason) = check_segment(prog, &args[1..]) {
            return Verdict {
                decision: safety_net_decision(false, true, false, false, false),
                reason: Some(reason),
            };
        }
    }

    Verdict {
        decision: safety_net_decision(false, false, false, false, false),
        reason: None,
    }
}

fn check_segment(prog: &str, args: &[String]) -> Option<String> {
    match prog {
        "rm" => {
            let mut recursive = false;
            let mut force = false;
            let mut targets: Vec<&str> = Vec::new();
            let mut after_dd = false;
            for arg in args {
                if !after_dd && arg == "--" {
                    after_dd = true;
                    continue;
                }
                if !after_dd && arg.starts_with("--") {
                    if arg == "--recursive" {
                        recursive = true;
                    } else if arg == "--force" {
                        force = true;
                    }
                    continue;
                }
                if !after_dd && arg.starts_with('-') && arg.len() > 1 {
                    for ch in arg[1..].chars() {
                        match ch {
                            'r' | 'R' => recursive = true,
                            'f' => force = true,
                            _ => {}
                        }
                    }
                    continue;
                }
                targets.push(arg.as_str());
            }
            if recursive && force {
                let all_tmp = !targets.is_empty() && targets.iter().all(|t| is_safe_tmp_target(t));
                if !all_tmp {
                    return Some(
                        "[Safety Net] Blocked `rm -rf` outside temporary directories. Remove targeted paths without `-rf` or confirm explicitly.".to_string(),
                    );
                }
            }
        }
        "git" => {
            // Skip global git flags (-C dir, -c k=v, --git-dir=...)
            let mut i = 0;
            while i < args.len() && args[i].starts_with('-') {
                let flag = args[i].as_str();
                if matches!(flag, "-C" | "-c" | "--git-dir" | "--work-tree") {
                    i += 2;
                } else {
                    i += 1;
                }
            }
            if i >= args.len() {
                return None;
            }
            let sub = args[i].as_str();
            let rest = &args[i + 1..];
            match sub {
                "push" => {
                    let is_force = rest.iter().any(|a| {
                        a == "-f"
                            || a == "--force"
                            || a == "--force-with-lease"
                            || a.starts_with("--force-with-lease=")
                            || a.starts_with('+')
                    });
                    if is_force {
                        let protected = rest.iter().any(|a| {
                            let bare = a.trim_start_matches('+');
                            let dest = bare.rsplit(':').next().unwrap_or(bare);
                            matches!(dest, "main" | "master" | "refs/heads/main" | "refs/heads/master")
                        });
                        if protected {
                            return Some(
                                "[Safety Net] Blocked force-push to main/master.".to_string(),
                            );
                        }
                    }
                    if rest.iter().any(|a| a == "--no-verify") {
                        return Some(
                            "[Safety Net] Blocked `git push --no-verify` (skips hooks).".to_string(),
                        );
                    }
                }
                "commit" => {
                    if rest.iter().any(|a| a == "--no-verify" || a == "-n") {
                        return Some(
                            "[Safety Net] Blocked `git commit --no-verify` (skips hooks).".to_string(),
                        );
                    }
                }
                "reset" => {
                    if rest.iter().any(|a| a == "--hard") {
                        return Some(
                            "[Safety Net] Blocked `git reset --hard` (discards uncommitted work).".to_string(),
                        );
                    }
                }
                "clean" => {
                    let has_f = rest.iter().any(|a| {
                        a == "--force" || (a.starts_with('-') && !a.starts_with("--") && a.contains('f'))
                    });
                    let dry = rest.iter().any(|a| {
                        a == "--dry-run" || (a.starts_with('-') && !a.starts_with("--") && a.contains('n'))
                    });
                    if has_f && !dry {
                        return Some(
                            "[Safety Net] Blocked `git clean -f` (deletes untracked files).".to_string(),
                        );
                    }
                }
                "checkout" => {
                    if rest.iter().any(|a| a == "--") {
                        return Some(
                            "[Safety Net] Blocked `git checkout -- <path>` (discards unstaged changes).".to_string(),
                        );
                    }
                }
                _ => {}
            }
        }
        _ => {}
    }
    None
}

/// Validate a literal temporary-directory target without traversal or shell expansion.
fn is_safe_tmp_target(target: &str) -> bool {
    if target.contains('$') || target.contains('`') || target.contains('~') || target.contains('\0') {
        return false;
    }
    if !(target.starts_with("/tmp/") || target.starts_with("/var/tmp/")) {
        return false;
    }
    let mut depth: i32 = 0;
    let rest = target
        .strip_prefix("/tmp/")
        .or_else(|| target.strip_prefix("/var/tmp/"))
        .unwrap_or("");
    if rest.is_empty() {
        return false;
    }
    for seg in rest.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            return false;
        }
        depth += 1;
    }
    depth >= 1
}

/// Evaluate PreToolUse Bash stdin JSON payload (fail-closed on malformed JSON).
pub fn evaluate_hook_stdin(raw: &str) -> Verdict {
    if raw.trim().is_empty() {
        return Verdict {
            decision: safety_net_decision(true, false, false, false, false),
            reason: Some("[Safety Net] Blocked: empty hook payload (fail-closed).".to_string()),
        };
    }
    let parsed = match json::parse(raw) {
        Ok(v) => v,
        Err(_) => {
            return Verdict {
                decision: safety_net_decision(true, false, false, false, false),
                reason: Some("[Safety Net] Blocked: malformed JSON hook payload (fail-closed).".to_string()),
            };
        }
    };
    let tool = parsed.get("tool_name").and_then(Value::as_str);
    if matches!(tool, Some(t) if t != "Bash") {
        return Verdict {
            decision: safety_net_decision(false, false, false, false, false),
            reason: None,
        };
    }
    let Some(cmd) = parsed
        .get("tool_input")
        .and_then(|ti| ti.get("command"))
        .and_then(Value::as_str)
    else {
        return Verdict {
            decision: safety_net_decision(true, false, false, false, false),
            reason: Some("[Safety Net] Blocked: missing Bash command in hook payload (fail-closed).".to_string()),
        };
    };
    evaluate_command(cmd)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocks_destructive_commands_and_allows_safe_ones() {
        assert_eq!(evaluate_command("git status -sb").decision, SafetyDecision::Allow);
        assert_eq!(evaluate_command("bun run typecheck").decision, SafetyDecision::Allow);
        assert_eq!(evaluate_command("rm -rf /tmp/foo").decision, SafetyDecision::Allow);
        assert_eq!(evaluate_command("rm -rf /tmp/foo/../../etc").decision, SafetyDecision::Block);
        assert_eq!(evaluate_command("rm -rf $TMPDIR/../src").decision, SafetyDecision::Block);
        assert_eq!(evaluate_command("rm -rf /tmp/").decision, SafetyDecision::Block);
        assert_eq!(evaluate_command("rm -rf ./src").decision, SafetyDecision::Block);
        assert_eq!(evaluate_hook_stdin("{invalid json").decision, SafetyDecision::Block);
        assert_eq!(evaluate_hook_stdin(r#"{"tool_name":"Bash","tool_input":{}}"#).decision, SafetyDecision::Block);
        assert_eq!(evaluate_command("git push --force origin main").decision, SafetyDecision::Block);
        assert_eq!(evaluate_command("git reset --hard HEAD~1").decision, SafetyDecision::Block);
        assert_eq!(evaluate_command("git commit --no-verify -m x").decision, SafetyDecision::Block);
        assert_eq!(evaluate_command("git clean -fd").decision, SafetyDecision::Block);
        assert_eq!(evaluate_command("git clean -nd").decision, SafetyDecision::Allow);
    }
}
