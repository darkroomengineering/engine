//! SIMD-accelerated shell tokenizer and fast-path destructive command guard.
//! Uses `policy::safety_net_decision` as its total decision kernel.

use crate::json::{self, Value};
use crate::policy::{safety_net_decision, SafetyDecision};
use crate::simd::{find_shell_meta, is_shell_meta, memchr, memchr2};
use std::borrow::Cow;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Segment {
    pub tokens: Vec<String>,
}

/// Explicit state machine for building a single shell token without allocations
/// in the common unescaped single-span case.
enum TokenBuf<'a> {
    Empty,
    Borrowed(&'a str),
    Owned(String),
}

impl<'a> TokenBuf<'a> {
    #[inline]
    fn push_str(&mut self, s: &'a str) {
        if s.is_empty() {
            self.mark_present();
            return;
        }
        match self {
            TokenBuf::Empty => *self = TokenBuf::Borrowed(s),
            TokenBuf::Borrowed(prev) if prev.is_empty() => *self = TokenBuf::Borrowed(s),
            TokenBuf::Borrowed(prev) => {
                let mut owned = String::with_capacity(prev.len() + s.len());
                owned.push_str(prev);
                owned.push_str(s);
                *self = TokenBuf::Owned(owned);
            }
            TokenBuf::Owned(owned) => owned.push_str(s),
        }
    }

    #[inline]
    fn push_char(&mut self, ch: char) {
        match self {
            TokenBuf::Empty => {
                let mut owned = String::with_capacity(ch.len_utf8());
                owned.push(ch);
                *self = TokenBuf::Owned(owned);
            }
            TokenBuf::Borrowed(prev) => {
                let mut owned = String::with_capacity(prev.len() + ch.len_utf8());
                owned.push_str(prev);
                owned.push(ch);
                *self = TokenBuf::Owned(owned);
            }
            TokenBuf::Owned(owned) => owned.push(ch),
        }
    }

    #[inline]
    fn mark_present(&mut self) {
        if matches!(self, TokenBuf::Empty) {
            *self = TokenBuf::Borrowed("");
        }
    }

    #[inline]
    fn take_into(&mut self, tokens: &mut Vec<Cow<'a, str>>) {
        match std::mem::replace(self, TokenBuf::Empty) {
            TokenBuf::Empty => {}
            TokenBuf::Borrowed(s) => tokens.push(Cow::Borrowed(s)),
            TokenBuf::Owned(s) => tokens.push(Cow::Owned(s)),
        }
    }
}

/// Stream shell command segments (`;`, `&&`, `||`, `|`, `\n`, `&`), respecting
/// single quotes, double quotes, and backslash escapes in strictly O(N) time.
/// Calls `on_segment` for each non-empty segment; stops early if it returns `false`.
fn for_each_segment<'a, F>(cmd: &'a str, mut on_segment: F)
where
    F: FnMut(&mut Vec<Cow<'a, str>>) -> bool,
{
    let bytes = cmd.as_bytes();
    let mut tokens: Vec<Cow<'a, str>> = Vec::new();
    let mut cur = TokenBuf::Empty;
    let mut i = 0;
    // Cached index of the next shell metacharacter (or `bytes.len()` if none).
    // Invariant: whenever `i < next_meta`, `bytes[i..next_meta]` has no shell metacharacters.
    let mut next_meta = 0usize;

    while i < bytes.len() {
        let b = bytes[i];
        match b {
            b' ' | b'\t' | b'\r' => {
                cur.take_into(&mut tokens);
                i += 1;
                while i < bytes.len() && matches!(bytes[i], b' ' | b'\t' | b'\r') {
                    i += 1;
                }
            }
            b';' | b'\n' => {
                cur.take_into(&mut tokens);
                if !tokens.is_empty() {
                    let cont = on_segment(&mut tokens);
                    tokens.clear();
                    if !cont {
                        return;
                    }
                }
                i += 1;
            }
            b'|' | b'&' => {
                cur.take_into(&mut tokens);
                if !tokens.is_empty() {
                    let cont = on_segment(&mut tokens);
                    tokens.clear();
                    if !cont {
                        return;
                    }
                }
                if i + 1 < bytes.len() && bytes[i + 1] == b {
                    i += 2;
                } else {
                    i += 1;
                }
            }
            b'\'' => {
                cur.mark_present();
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
                cur.mark_present();
                i += 1;
                while i < bytes.len() {
                    match memchr2(b'"', b'\\', &bytes[i..]) {
                        Some(rel) => {
                            if rel > 0 {
                                cur.push_str(&cmd[i..i + rel]);
                                i += rel;
                            }
                            if bytes[i] == b'"' {
                                i += 1;
                                break;
                            }
                            // bytes[i] == b'\\'
                            if let Some(ch) = cmd[i + 1..].chars().next() {
                                cur.push_char(ch);
                                i += 1 + ch.len_utf8();
                            } else {
                                cur.push_char('\\');
                                i += 1;
                            }
                        }
                        None => {
                            cur.push_str(&cmd[i..]);
                            i = bytes.len();
                            break;
                        }
                    }
                }
            }
            b'\\' => {
                cur.mark_present();
                if let Some(ch) = cmd[i + 1..].chars().next() {
                    cur.push_char(ch);
                    i += 1 + ch.len_utf8();
                } else {
                    i += 1;
                }
            }
            _ => {
                if is_shell_meta(b) {
                    // Metacharacter like `(`, `)`, `<`, `>`, `$`, `` ` `` (all ASCII).
                    cur.push_char(b as char);
                    i += 1;
                } else {
                    let start = i;
                    if next_meta <= start {
                        next_meta = find_shell_meta(&bytes[start..])
                            .map(|rel| start + rel)
                            .unwrap_or(bytes.len());
                    }
                    let mut end = start + 1;
                    while end < next_meta && !matches!(bytes[end], b' ' | b'\t' | b'\r') {
                        end += 1;
                    }
                    cur.push_str(&cmd[start..end]);
                    i = end;
                }
            }
        }
    }
    cur.take_into(&mut tokens);
    if !tokens.is_empty() {
        let _ = on_segment(&mut tokens);
    }
}

/// Split a shell command line into command segments (`;`, `&&`, `||`, `|`, `\n`, `&`),
/// respecting single quotes, double quotes, and backslash escapes, using SIMD to
/// skip spans free of shell metacharacters.
pub fn split_segments(cmd: &str) -> Vec<Segment> {
    let mut segments = Vec::new();
    for_each_segment(cmd, |tokens| {
        segments.push(Segment {
            tokens: tokens.drain(..).map(Cow::into_owned).collect(),
        });
        true
    });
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

    let mut blocked_reason: Option<String> = None;
    for_each_segment(trimmed, |tokens| {
        let mut idx = 0;
        // Skip leading env assignments (FOO=bar) and wrapper commands (sudo, env, command, time).
        while idx < tokens.len() {
            let t = tokens[idx].as_ref();
            if t.contains('=') && !t.starts_with('-') && !t.starts_with('/') {
                idx += 1;
                continue;
            }
            if matches!(t, "sudo" | "env" | "command" | "time" | "noglob") {
                idx += 1;
                while idx < tokens.len() && tokens[idx].starts_with('-') {
                    idx += 1;
                }
                continue;
            }
            break;
        }
        let args = &tokens[idx..];
        if args.is_empty() {
            return true;
        }
        let prog = args[0].rsplit('/').next().unwrap_or(args[0].as_ref());

        if let Some(reason) = check_segment(prog, &args[1..]) {
            blocked_reason = Some(reason);
            return false;
        }
        true
    });

    if let Some(reason) = blocked_reason {
        Verdict {
            decision: safety_net_decision(false, true, false, false, false),
            reason: Some(reason),
        }
    } else {
        Verdict {
            decision: safety_net_decision(false, false, false, false, false),
            reason: None,
        }
    }
}

fn check_segment(prog: &str, args: &[Cow<'_, str>]) -> Option<String> {
    match prog {
        "rm" => {
            let mut recursive = false;
            let mut force = false;
            let mut targets: Vec<&str> = Vec::new();
            let mut after_dd = false;
            for raw_arg in args {
                let arg = raw_arg.as_ref();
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
                targets.push(arg);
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
                let flag = args[i].as_ref();
                if matches!(flag, "-C" | "-c" | "--git-dir" | "--work-tree") {
                    i += 2;
                } else {
                    i += 1;
                }
            }
            if i >= args.len() {
                return None;
            }
            let sub = args[i].as_ref();
            let rest = &args[i + 1..];
            match sub {
                "push" => {
                    let is_force = rest.iter().any(|a| {
                        let a = a.as_ref();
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
                    if rest.iter().any(|a| a.as_ref() == "--no-verify") {
                        return Some(
                            "[Safety Net] Blocked `git push --no-verify` (skips hooks).".to_string(),
                        );
                    }
                }
                "commit" => {
                    if rest.iter().any(|a| a.as_ref() == "--no-verify" || a.as_ref() == "-n") {
                        return Some(
                            "[Safety Net] Blocked `git commit --no-verify` (skips hooks).".to_string(),
                        );
                    }
                }
                "reset" => {
                    if rest.iter().any(|a| a.as_ref() == "--hard") {
                        return Some(
                            "[Safety Net] Blocked `git reset --hard` (discards uncommitted work).".to_string(),
                        );
                    }
                }
                "clean" => {
                    let has_f = rest.iter().any(|a| {
                        let a = a.as_ref();
                        a == "--force" || (a.starts_with('-') && !a.starts_with("--") && a.contains('f'))
                    });
                    let dry = rest.iter().any(|a| {
                        let a = a.as_ref();
                        a == "--dry-run" || (a.starts_with('-') && !a.starts_with("--") && a.contains('n'))
                    });
                    if has_f && !dry {
                        return Some(
                            "[Safety Net] Blocked `git clean -f` (deletes untracked files).".to_string(),
                        );
                    }
                }
                "checkout" => {
                    if rest.iter().any(|a| a.as_ref() == "--") {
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
    use std::time::Instant;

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

    #[test]
    fn linear_scaling_on_50k_tokens_and_trailing_block() {
        let cmd_5k = format!("echo {}", "a ".repeat(5_000));
        let cmd_50k = format!("echo {}", "a ".repeat(50_000));
        let cmd_50k_block = format!("echo {} && rm -rf /", "a ".repeat(50_000));

        // Warm up allocator / caches.
        let _ = evaluate_command(&cmd_5k);

        let t0 = Instant::now();
        let v5k = evaluate_command(&cmd_5k);
        let d5k = t0.elapsed();
        assert_eq!(v5k.decision, SafetyDecision::Allow);

        let t1 = Instant::now();
        let v50k = evaluate_command(&cmd_50k);
        let d50k = t1.elapsed();
        assert_eq!(v50k.decision, SafetyDecision::Allow);

        // 50k tokens must finish well under 20 ms in release builds (and remain linear, not 100x quadratic).
        let budget_ms: u128 = if cfg!(debug_assertions) { 200 } else { 20 };
        assert!(
            d50k.as_millis() < budget_ms,
            "50k-token evaluate_command took {:?} (expected < {} ms)",
            d50k,
            budget_ms
        );
        // Scaling check: 10x input must stay far below 100x quadratic growth.
        let baseline_ns = d5k.as_nanos().max(1);
        let ratio = d50k.as_nanos() as f64 / baseline_ns as f64;
        assert!(
            ratio < 40.0,
            "50k/5k ratio was {:.2}x (5k={:?}, 50k={:?}); expected linear (~10x), not quadratic (~100x)",
            ratio,
            d5k,
            d50k
        );

        // split_segments must also produce exact token count in linear time.
        let t2 = Instant::now();
        let segs = split_segments(&cmd_50k);
        let d_split = t2.elapsed();
        assert_eq!(segs.len(), 1);
        assert_eq!(segs[0].tokens.len(), 50_001);
        assert_eq!(segs[0].tokens[0], "echo");
        assert_eq!(segs[0].tokens[50_000], "a");
        assert!(
            d_split.as_millis() < budget_ms,
            "50k-token split_segments took {:?} (expected < {} ms)",
            d_split,
            budget_ms
        );

        // Trailing destructive command after 50,000 safe tokens MUST still block!
        let v_block = evaluate_command(&cmd_50k_block);
        assert_eq!(v_block.decision, SafetyDecision::Block);
        assert!(v_block.reason.as_deref().unwrap_or("").contains("rm -rf"));

        // Also check other segment separators after 50k tokens.
        for sep in [";", "||", "|", "\n"] {
            let cmd = format!("echo {}{} rm -rf /", "a ".repeat(50_000), sep);
            assert_eq!(
                evaluate_command(&cmd).decision,
                SafetyDecision::Block,
                "failed to block after 50k tokens with separator {:?}",
                sep
            );
        }
    }

    #[test]
    fn preserves_multibyte_utf8_in_quotes_and_escapes() {
        // Double quotes + trailing block
        let segs = split_segments(r#"echo "héllo 🚀" && rm -rf /"#);
        assert_eq!(segs.len(), 2);
        assert_eq!(segs[0].tokens, vec!["echo", "héllo 🚀"]);
        assert_eq!(segs[1].tokens, vec!["rm", "-rf", "/"]);
        assert_eq!(
            evaluate_command(r#"echo "héllo 🚀" && rm -rf /"#).decision,
            SafetyDecision::Block
        );

        // Safe git commit with UTF-8 message
        let segs = split_segments(r#"git commit -m "café""#);
        assert_eq!(segs.len(), 1);
        assert_eq!(segs[0].tokens, vec!["git", "commit", "-m", "café"]);
        assert_eq!(
            evaluate_command(r#"git commit -m "café""#).decision,
            SafetyDecision::Allow
        );

        // Single quotes with UTF-8
        let segs = split_segments("echo 'héllo 🚀 日本語'");
        assert_eq!(segs.len(), 1);
        assert_eq!(segs[0].tokens, vec!["echo", "héllo 🚀 日本語"]);

        // Backslash-escaped multi-byte UTF-8 (unquoted and inside double quotes)
        let segs = split_segments(r#"echo \é \🚀 "a\é\🚀\"b" café"#);
        assert_eq!(segs.len(), 1);
        assert_eq!(segs[0].tokens, vec!["echo", "é", "🚀", "aé🚀\"b", "café"]);

        // Unquoted multi-byte UTF-8 adjacent to metacharacters
        let segs = split_segments("echo 🚀;rm -rf /");
        assert_eq!(segs.len(), 2);
        assert_eq!(segs[0].tokens, vec!["echo", "🚀"]);
        assert_eq!(segs[1].tokens, vec!["rm", "-rf", "/"]);
        assert_eq!(evaluate_command("echo 🚀;rm -rf /").decision, SafetyDecision::Block);
    }

    #[test]
    fn handles_tokenizer_edge_cases_and_huge_double_quoted_strings() {
        // Unclosed quotes (ASCII, UTF-8, trailing backslash)
        assert_eq!(split_segments(r#"echo "unclosed"#)[0].tokens, vec!["echo", "unclosed"]);
        assert_eq!(split_segments(r#"echo "héllo\"#)[0].tokens, vec!["echo", "héllo\\"]);
        assert_eq!(split_segments("echo 'unclosed 🚀")[0].tokens, vec!["echo", "unclosed 🚀"]);

        // Trailing backslash (standalone and attached)
        assert_eq!(split_segments(r#"echo \"#)[0].tokens, vec!["echo", ""]);
        assert_eq!(split_segments(r#"echo foo\"#)[0].tokens, vec!["echo", "foo"]);

        // Empty segments and empty quoted tokens
        assert!(split_segments("   ; ; && || | \n  ").is_empty());
        assert_eq!(split_segments(r#"echo "" '' ""abc abc"" ''def def''"#)[0].tokens, vec!["echo", "", "", "abc", "abc", "def", "def"]);

        // Nested escaped quotes (sh -c "...")
        let nested = split_segments(r#"sh -c "echo \"hi\" && rm -rf \"/tmp/a b\"""#);
        assert_eq!(nested.len(), 1);
        assert_eq!(nested[0].tokens, vec!["sh", "-c", r#"echo "hi" && rm -rf "/tmp/a b""#]);

        let nested_utf8 = split_segments(r#"sh -c "echo \"héllo 🚀\"""#);
        assert_eq!(nested_utf8.len(), 1);
        assert_eq!(nested_utf8[0].tokens, vec!["sh", "-c", r#"echo "héllo 🚀""#]);

        // Unquoted metacharacters like $(...) and redirects
        let meta = split_segments("echo $(foo) a>b foo(bar)");
        assert_eq!(meta.len(), 1);
        assert_eq!(meta[0].tokens, vec!["echo", "$(foo)", "a>b", "foo(bar)"]);

        // Huge 500 KB double-quoted string (safe and trailing block)
        let payload = "x".repeat(500_000);
        let huge_safe = format!(r#"curl -d "{}""#, payload);
        let t0 = Instant::now();
        let verdict_safe = evaluate_command(&huge_safe);
        let d_huge = t0.elapsed();
        assert_eq!(verdict_safe.decision, SafetyDecision::Allow);
        let budget_ms: u128 = if cfg!(debug_assertions) { 200 } else { 20 };
        assert!(
            d_huge.as_millis() < budget_ms,
            "500 KB double-quoted evaluate_command took {:?} (expected < {} ms)",
            d_huge,
            budget_ms
        );

        let huge_segs = split_segments(&huge_safe);
        assert_eq!(huge_segs.len(), 1);
        assert_eq!(huge_segs[0].tokens.len(), 3);
        assert_eq!(huge_segs[0].tokens[2].len(), 500_000);

        let huge_block = format!(r#"curl -d "{} \"é\"" && rm -rf /"#, payload);
        assert_eq!(evaluate_command(&huge_block).decision, SafetyDecision::Block);
    }
}
