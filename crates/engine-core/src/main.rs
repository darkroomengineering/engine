use engine_core::agent_priority;
use engine_core::codemap::mcp::{dispatch_tool, run_mcp_stdio};
use engine_core::fastpath;
use engine_core::freeze_guard;
use engine_core::json::Value;
use engine_core::policy::{dispatch_outcome, DispatchOutcome, SafetyDecision};
use engine_core::safety_net;
use engine_core::verify_hooks;
use std::collections::{BTreeMap, HashSet};
use std::env;
use std::fs;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{self, Command, Stdio};
use std::time::{SystemTime, UNIX_EPOCH};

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

/// A path outside every test directory and test file name `test-protect.ts` knows.
fn is_fast_safe_edit_path(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    let mut parts = lower.split(['/', '\\']).rev();
    let name = parts.next().unwrap_or("");
    let is_test_name = name.contains(".test.")
        || name.contains(".spec.")
        || name.contains("_test.")
        || name.starts_with("test_");
    !(is_test_name || parts.any(|dir| matches!(dir, "__tests__" | "tests" | "test" | "e2e")))
}

const MAX_EDIT_CHECK_BYTES: u64 = 4 * 1024 * 1024;
const MAX_KNOWLEDGE_INDEX_BYTES: u64 = 2 * 1024 * 1024;
const MAX_KNOWLEDGE_HINTS_BYTES: u64 = 2 * 1024 * 1024;
const KNOWLEDGE_INDEX_TTL_MS: i128 = 6 * 60 * 60 * 1000;
const KNOWLEDGE_QUALIFY_THRESHOLD: u32 = 3;
const KNOWLEDGE_MAX_HAYSTACK_CHARS: usize = 20_000;

/// Sorted mirror of `STOP_WORDS` in `src/lib/knowledge-hint.ts`.
const KNOWLEDGE_STOP_WORDS: &[&str] = &[
    "a", "an", "and", "are", "as", "at", "be", "by", "for", "from", "in", "into", "is", "it",
    "its", "no", "not", "of", "on", "only", "or", "the", "to", "vs", "when", "with", "without",
];

/// Sorted mirror of `GENERIC_TOKENS` in `src/lib/knowledge-hint.ts`.
const KNOWLEDGE_GENERIC_TOKENS: &[&str] = &[
    "agents",
    "animation",
    "api",
    "app",
    "build",
    "ci",
    "cli",
    "code",
    "code-style",
    "conventions",
    "css",
    "debugging",
    "dev",
    "docs",
    "email",
    "error",
    "frontend",
    "git",
    "github",
    "hooks",
    "layout",
    "macos",
    "maintenance",
    "mcp",
    "meta",
    "models",
    "naming",
    "nextjs",
    "performance",
    "production",
    "publishing",
    "push",
    "react",
    "release",
    "rendering",
    "scroll",
    "settings",
    "testing",
    "tests",
    "tooling",
    "workflow",
];

/// Open a regular file once without following into a blocking FIFO/device open.
/// Verifies `fstat` (`file.metadata().is_file()`) on the opened descriptor to
/// avoid a TOCTOU race between `stat` and `open`.
fn open_regular_file(path: &Path) -> Option<(fs::File, fs::Metadata)> {
    let mut opts = fs::OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;

        #[cfg(any(
            target_os = "macos",
            target_os = "ios",
            target_os = "freebsd",
            target_os = "openbsd",
            target_os = "netbsd",
            target_os = "dragonfly"
        ))]
        const O_NONBLOCK: i32 = 0x0004;

        #[cfg(all(
            target_os = "linux",
            any(
                target_arch = "x86_64",
                target_arch = "x86",
                target_arch = "aarch64",
                target_arch = "arm",
                target_arch = "riscv64"
            )
        ))]
        const O_NONBLOCK: i32 = 0x0800;

        #[cfg(not(any(
            target_os = "macos",
            target_os = "ios",
            target_os = "freebsd",
            target_os = "openbsd",
            target_os = "netbsd",
            target_os = "dragonfly",
            all(
                target_os = "linux",
                any(
                    target_arch = "x86_64",
                    target_arch = "x86",
                    target_arch = "aarch64",
                    target_arch = "arm",
                    target_arch = "riscv64"
                )
            )
        )))]
        const O_NONBLOCK: i32 = 0;

        if O_NONBLOCK != 0 {
            opts.custom_flags(O_NONBLOCK);
        } else if !path.is_file() {
            return None;
        }
    }
    #[cfg(not(unix))]
    {
        if !path.is_file() {
            return None;
        }
    }

    let file = opts.open(path).ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() {
        return None;
    }
    Some((file, meta))
}

/// Whether `pre-edit-validate.ts` would stay silent: the path is a regular file, and
/// the old text is empty or occurs exactly once within `MAX_EDIT_CHECK_BYTES`.
fn edit_applies_once(path: &Path, old_string: &str) -> bool {
    let Some((file, meta)) = open_regular_file(path) else {
        return false;
    };
    if old_string.is_empty() {
        return true;
    }
    if meta.len() > MAX_EDIT_CHECK_BYTES {
        return false;
    }
    let mut buf = Vec::with_capacity((meta.len() as usize).min(MAX_EDIT_CHECK_BYTES as usize));
    if file
        .take(MAX_EDIT_CHECK_BYTES + 1)
        .read_to_end(&mut buf)
        .is_err()
    {
        return false;
    }
    if buf.len() as u64 > MAX_EDIT_CHECK_BYTES {
        return false;
    }
    let Ok(content) = std::str::from_utf8(&buf) else {
        return false;
    };
    let mut matches = content.match_indices(old_string);
    matches.next().is_some() && matches.next().is_none()
}

fn is_valid_knowledge_repo(repo: &str) -> bool {
    let Some((owner, name)) = repo.split_once('/') else {
        return false;
    };
    if name.contains('/') || owner.is_empty() || name.is_empty() {
        return false;
    }
    let valid_part = |part: &str| {
        part != "."
            && part != ".."
            && part
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    };
    valid_part(owner) && valid_part(name)
}

fn expected_knowledge_source() -> Option<String> {
    let repo = env::var("KNOWLEDGE_REPO").ok()?;
    if !is_valid_knowledge_repo(&repo) {
        return None;
    }
    let host = match env::var("GH_HOST") {
        Ok(h) if !h.is_empty() => h,
        _ => "github.com".to_string(),
    };
    Some(format!("{host}/{repo}").to_lowercase())
}

fn is_leap_year(year: i64) -> bool {
    (year % 4 == 0 && year % 100 != 0) || (year % 400 == 0)
}

fn days_in_month(year: i64, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if is_leap_year(year) {
                29
            } else {
                28
            }
        }
        _ => 0,
    }
}

/// Days since Unix epoch (1970-01-01) for a valid Gregorian civil date.
fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m = month as u64;
    let d = day as u64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + (doe as i64) - 719_468
}

fn parse_ascii_digits(bytes: &[u8]) -> Option<u32> {
    if bytes.is_empty() {
        return None;
    }
    let mut val: u32 = 0;
    for &b in bytes {
        if !b.is_ascii_digit() {
            return None;
        }
        val = val.checked_mul(10)?.checked_add((b - b'0') as u32)?;
    }
    Some(val)
}

/// Parse an ISO-8601 timestamp with explicit timezone (`Z` or `±HH:MM` / `±HHMM`)
/// into Unix epoch milliseconds.
fn parse_iso8601_millis(input: &str) -> Option<i128> {
    let b = input.as_bytes();
    // Minimum: YYYY-MM-DDTHH:MM:SSZ (20 bytes)
    if b.len() < 20 {
        return None;
    }
    if b[4] != b'-'
        || b[7] != b'-'
        || !matches!(b[10], b'T' | b't' | b' ')
        || b[13] != b':'
        || b[16] != b':'
    {
        return None;
    }
    let year = parse_ascii_digits(&b[0..4])? as i64;
    let month = parse_ascii_digits(&b[5..7])?;
    let day = parse_ascii_digits(&b[8..10])?;
    let hour = parse_ascii_digits(&b[11..13])?;
    let minute = parse_ascii_digits(&b[14..16])?;
    let second = parse_ascii_digits(&b[17..19])?;

    if !(1..=12).contains(&month)
        || day < 1
        || day > days_in_month(year, month)
        || hour > 23
        || minute > 59
        || second > 59
    {
        return None;
    }

    let mut pos = 19;
    let mut millis: i128 = 0;
    if b.get(pos) == Some(&b'.') {
        pos += 1;
        let frac_start = pos;
        let mut scale: i128 = 100;
        while let Some(&c) = b.get(pos) {
            if !c.is_ascii_digit() {
                break;
            }
            if scale > 0 {
                millis += ((c - b'0') as i128) * scale;
                scale /= 10;
            }
            pos += 1;
        }
        if pos == frac_start {
            return None;
        }
    }

    let tz_offset_secs: i128 = match b.get(pos) {
        Some(b'Z' | b'z') => {
            pos += 1;
            0
        }
        Some(&sign @ (b'+' | b'-')) => {
            pos += 1;
            let tz_hour = parse_ascii_digits(b.get(pos..pos + 2)?)?;
            pos += 2;
            if b.get(pos) == Some(&b':') {
                pos += 1;
            }
            let tz_min = parse_ascii_digits(b.get(pos..pos + 2)?)?;
            pos += 2;
            if tz_hour > 23 || tz_min > 59 {
                return None;
            }
            let total = (tz_hour as i128) * 3_600 + (tz_min as i128) * 60;
            if sign == b'+' { total } else { -total }
        }
        _ => return None,
    };

    if pos != b.len() {
        return None;
    }

    let days = days_from_civil(year, month, day) as i128;
    let secs = days * 86_400
        + (hour as i128) * 3_600
        + (minute as i128) * 60
        + (second as i128)
        - tz_offset_secs;
    Some(secs * 1_000 + millis)
}

fn now_unix_millis() -> Option<i128> {
    let dur = SystemTime::now().duration_since(UNIX_EPOCH).ok()?;
    Some(dur.as_millis() as i128)
}

fn is_stop_word(tok: &str) -> bool {
    KNOWLEDGE_STOP_WORDS.binary_search(&tok).is_ok()
}

fn is_generic_token(tok: &str) -> bool {
    KNOWLEDGE_GENERIC_TOKENS.binary_search(&tok).is_ok()
}

fn is_string_array(val: &Value) -> bool {
    val.as_array()
        .is_some_and(|arr| arr.iter().all(|item| item.as_str().is_some()))
}

fn is_valid_note_shape(val: &Value) -> bool {
    val.get("name").and_then(Value::as_str).is_some()
        && val.get("kind").and_then(Value::as_str).is_some()
        && val.get("hook").and_then(Value::as_str).is_some()
        && val.get("tags").is_some_and(is_string_array)
        && val.get("scope").is_none_or(is_string_array)
        && val.get("stack").is_none_or(is_string_array)
}

fn build_capped_haystack(parts: &[&str]) -> String {
    let mut out = String::new();
    let mut count = 0usize;
    for (i, part) in parts.iter().enumerate() {
        if count >= KNOWLEDGE_MAX_HAYSTACK_CHARS {
            break;
        }
        if i > 0 {
            out.push(' ');
            count += 1;
            if count >= KNOWLEDGE_MAX_HAYSTACK_CHARS {
                break;
            }
        }
        for ch in part.chars() {
            if count >= KNOWLEDGE_MAX_HAYSTACK_CHARS {
                break;
            }
            if ch.is_ascii() {
                out.push(ch.to_ascii_lowercase());
            } else {
                for lc in ch.to_lowercase() {
                    out.push(lc);
                }
            }
            count += 1;
        }
    }
    out
}

/// Whole-word match for an ASCII `candidate` in lowercased `hay`, matching
/// `/(?:^|[^a-z0-9])<candidate>(?:$|[^a-z0-9])/i` in `src/lib/knowledge-hint.ts`.
fn whole_word_match(candidate: &str, hay: &str) -> bool {
    if candidate.is_empty() || candidate.len() > hay.len() {
        return false;
    }
    let bytes = hay.as_bytes();
    let mut offset = 0;
    while let Some(rel) = hay[offset..].find(candidate) {
        let start = offset + rel;
        let end = start + candidate.len();
        let left_ok = start == 0 || !bytes[start - 1].is_ascii_alphanumeric();
        let right_ok = end == bytes.len() || !bytes[end].is_ascii_alphanumeric();
        if left_ok && right_ok {
            return true;
        }
        offset = start + 1;
    }
    false
}

fn token_matches_ascii(token: &str, hay: &str) -> bool {
    if whole_word_match(token, hay) {
        return true;
    }
    if token.len() > 3
        && let Some(singular) = token.strip_suffix('s')
    {
        return whole_word_match(singular, hay);
    }
    false
}

/// Conservative check for a single note: returns `true` if any token is non-ASCII
/// (deferring Unicode case-folding to Bun) or if matched tokens reach score >= 3.
fn note_may_qualify(note: &Value, hay: &str) -> bool {
    let Some(name) = note.get("name").and_then(Value::as_str) else {
        return false;
    };
    let Some(tags) = note.get("tags").and_then(Value::as_array) else {
        return false;
    };

    let mut tag_tokens: HashSet<String> = HashSet::with_capacity(tags.len());
    for tag_val in tags {
        let Some(raw_tag) = tag_val.as_str() else {
            return false;
        };
        let trimmed = raw_tag.trim();
        if !trimmed.is_ascii() {
            return true;
        }
        let tok = trimmed.to_ascii_lowercase();
        if tok.len() < 3 || is_stop_word(&tok) {
            continue;
        }
        tag_tokens.insert(tok);
    }

    let mut seen: HashSet<String> = HashSet::with_capacity(tag_tokens.len() + 8);
    let mut score: u32 = 0;

    for raw_part in name.split('-') {
        let trimmed = raw_part.trim();
        if !trimmed.is_ascii() {
            return true;
        }
        let tok = trimmed.to_ascii_lowercase();
        if tok.len() < 3 || is_stop_word(&tok) {
            continue;
        }
        if seen.contains(&tok) {
            continue;
        }
        let weight = if is_generic_token(&tok) {
            1
        } else if tag_tokens.contains(&tok) {
            3
        } else {
            2
        };
        if token_matches_ascii(&tok, hay) {
            score += weight;
            if score >= KNOWLEDGE_QUALIFY_THRESHOLD {
                return true;
            }
        }
        seen.insert(tok);
    }

    for tok in &tag_tokens {
        if seen.contains(tok) {
            continue;
        }
        let weight = if is_generic_token(tok) { 1 } else { 3 };
        if token_matches_ascii(tok, hay) {
            score += weight;
            if score >= KNOWLEDGE_QUALIFY_THRESHOLD {
                return true;
            }
        }
    }

    false
}

fn is_safe_session_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && !id.starts_with('.')
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

/// Mirror of `parseHintState` in `src/hooks/knowledge-hint.ts`. Returns `None`
/// on any unexpected shape so the caller conservatively delegates to Bun.
fn parse_shown_knowledge_hints(value: &Value, session_id: &str) -> Option<HashSet<String>> {
    let sessions = value.as_object()?.get("sessions")?.as_object()?;
    for entry in sessions.values() {
        if !is_string_array(entry) {
            return None;
        }
    }
    let mut shown = HashSet::new();
    if let Some(arr) = sessions.get(session_id).and_then(Value::as_array) {
        for item in arr {
            if let Some(name) = item.as_str() {
                shown.insert(name.to_string());
            }
        }
    }
    Some(shown)
}

fn load_shown_knowledge_hints(hints_path: &Path, session_id: &str) -> Option<HashSet<String>> {
    let (file, meta) = open_regular_file(hints_path)?;
    if meta.len() > MAX_KNOWLEDGE_HINTS_BYTES {
        return None;
    }
    let mut buf = Vec::with_capacity((meta.len() as usize).min(MAX_KNOWLEDGE_HINTS_BYTES as usize));
    file.take(MAX_KNOWLEDGE_HINTS_BYTES + 1)
        .read_to_end(&mut buf)
        .ok()?;
    if buf.len() as u64 > MAX_KNOWLEDGE_HINTS_BYTES {
        return None;
    }
    let text = std::str::from_utf8(&buf).ok()?;
    let value = engine_core::json::parse(text).ok()?;
    parse_shown_knowledge_hints(&value, session_id)
}

/// Pure pre-filter over a parsed `knowledge-index.json` value. Returns `true`
/// only when `knowledge-hint.ts` could emit a hint (delegate to Bun), and
/// `false` when it is guaranteed to stay silent (stay on native fast path).
fn knowledge_index_may_match_with_shown<F>(
    value: &Value,
    expected_source: &str,
    now_ms: i128,
    parts: &[&str],
    mut load_shown: F,
) -> bool
where
    F: FnMut() -> Option<HashSet<String>>,
{
    if value.get("source").and_then(Value::as_str) != Some(expected_source) {
        return false;
    }
    let Some(checked_at) = value.get("checkedAt").and_then(Value::as_str) else {
        return false;
    };
    let Some(checked_ms) = parse_iso8601_millis(checked_at) else {
        return false;
    };
    let age_ms = now_ms - checked_ms;
    if !(0..KNOWLEDGE_INDEX_TTL_MS).contains(&age_ms) {
        return false;
    }
    let Some(notes) = value.get("notes").and_then(Value::as_array) else {
        return false;
    };
    if notes.is_empty() || !notes.iter().all(is_valid_note_shape) {
        return false;
    }

    let hay = build_capped_haystack(parts);
    if hay.trim().is_empty() {
        return false;
    }

    let mut shown_cache: Option<Option<HashSet<String>>> = None;
    for note in notes {
        if !note_may_qualify(note, &hay) {
            continue;
        }
        let shown = shown_cache.get_or_insert_with(&mut load_shown);
        let Some(shown_set) = shown.as_ref() else {
            return true;
        };
        let Some(name) = note.get("name").and_then(Value::as_str) else {
            return true;
        };
        if !shown_set.contains(name) {
            return true;
        }
    }
    false
}

#[cfg(test)]
fn knowledge_index_may_match(
    value: &Value,
    expected_source: &str,
    now_ms: i128,
    parts: &[&str],
) -> bool {
    knowledge_index_may_match_with_shown(value, expected_source, now_ms, parts, || None)
}

fn may_emit_knowledge_hint_for_source(
    index_path: &Path,
    hints_path: &Path,
    session_id: &str,
    expected_source: &str,
    now_ms: i128,
    parts: &[&str],
) -> bool {
    let Some((file, meta)) = open_regular_file(index_path) else {
        return false;
    };
    if meta.len() > MAX_KNOWLEDGE_INDEX_BYTES {
        // Delegate oversized indexes to Bun rather than silently suppressing hints.
        return true;
    }
    let mut buf = Vec::with_capacity((meta.len() as usize).min(MAX_KNOWLEDGE_INDEX_BYTES as usize));
    if file
        .take(MAX_KNOWLEDGE_INDEX_BYTES + 1)
        .read_to_end(&mut buf)
        .is_err()
    {
        return false;
    }
    if buf.len() as u64 > MAX_KNOWLEDGE_INDEX_BYTES {
        return true;
    }
    let Ok(text) = std::str::from_utf8(&buf) else {
        return false;
    };
    let Ok(value) = engine_core::json::parse(text) else {
        // Matches JS `readState` returning `null` on invalid JSON.
        return false;
    };
    knowledge_index_may_match_with_shown(&value, expected_source, now_ms, parts, || {
        load_shown_knowledge_hints(hints_path, session_id)
    })
}

fn may_emit_knowledge_hint(
    index_path: &Path,
    hints_path: &Path,
    session_id: &str,
    parts: &[&str],
) -> bool {
    let Some(expected_source) = expected_knowledge_source() else {
        return false;
    };
    let Some(now_ms) = now_unix_millis() else {
        return false;
    };
    may_emit_knowledge_hint_for_source(
        index_path,
        hints_path,
        session_id,
        &expected_source,
        now_ms,
        parts,
    )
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

    if event_name == "UserPromptSubmit" {
        let claude_home = claude_home_dir();
        if fastpath::user_prompt_submit_is_fast_silent(&raw, &claude_home) {
            return;
        }
        if let Some(sc) = script.as_deref() {
            delegate_to_bun(config.as_deref(), sc, event_name, allow.as_deref(), &raw);
        }
        return;
    }

    if event_name == "PostToolUse" {
        let claude_home = claude_home_dir();
        if fastpath::post_tool_use_is_fast_silent(&raw, &claude_home) {
            return;
        }
        if let Some(sc) = script.as_deref() {
            delegate_to_bun(config.as_deref(), sc, event_name, allow.as_deref(), &raw);
        }
        return;
    }

    if event_name == "Stop" {
        if fastpath::stop_is_fast_silent(&raw) {
            return;
        }
        if let Some(sc) = script.as_deref() {
            delegate_to_bun(config.as_deref(), sc, event_name, allow.as_deref(), &raw);
        }
        return;
    }

    if event_name != "PreToolUse" {
        if let Some(sc) = script.as_deref() {
            delegate_to_bun(config.as_deref(), sc, event_name, allow.as_deref(), &raw);
        }
        return;
    }

    let parsed = match engine_core::json::parse(&raw) {
        Ok(v) => v,
        Err(_) => {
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
    };
    let tool_name = parsed
        .get("tool_name")
        .and_then(Value::as_str)
        .unwrap_or("");
    let session_id = parsed
        .get("session_id")
        .and_then(Value::as_str)
        .filter(|s| is_safe_session_id(s))
        .unwrap_or("unknown");

    let mut block_reason: Option<String> = None;
    let mut needs_bun_fallback = false;

    let input_str = |key: &str| {
        parsed
            .get("tool_input")
            .and_then(|v| v.get(key))
            .and_then(Value::as_str)
    };
    let claude_tmp = claude_home_dir().join("tmp");
    let knowledge_index_path = claude_tmp.join("knowledge-index.json");
    let knowledge_hints_path = claude_tmp.join("knowledge-hints.json");

    if tool_name == "Bash" {
        if script.is_some() {
            let command = input_str("command").unwrap_or("");
            // Commands accepted by `is_fast_safe_compound_bash` are unconditionally
            // safe and never blocked or altered by `--safety-net-allow` or override
            // files, so check the fast path before delegating.
            let fast_safe = input_str("command").is_some_and(fastpath::is_fast_safe_compound_bash);
            needs_bun_fallback = env::var("CC_SAFETY_TEST_CRASH").is_ok()
                || !fast_safe
                || may_emit_knowledge_hint(
                    &knowledge_index_path,
                    &knowledge_hints_path,
                    session_id,
                    &[command],
                );
        } else {
            let verdict = safety_net::evaluate_hook_stdin(&raw);
            if verdict.decision == SafetyDecision::Block {
                block_reason = verdict.reason;
            }
        }
    } else if matches!(tool_name, "Edit" | "Write") {
        block_reason = freeze_guard::evaluate_parsed(&parsed, &cwd);
        if block_reason.is_none() && script.is_some() {
            let file_path = input_str("file_path").unwrap_or("");
            let knowledge_parts: [&str; 2] = if tool_name == "Edit" {
                [file_path, input_str("new_string").unwrap_or("")]
            } else {
                [file_path, input_str("content").unwrap_or("")]
            };
            let edit_needs_check = || {
                tool_name == "Edit"
                    && !file_path.is_empty()
                    && !edit_applies_once(
                        &cwd.join(file_path),
                        input_str("old_string").unwrap_or(""),
                    )
            };
            needs_bun_fallback = !is_fast_safe_edit_path(file_path)
                || may_emit_knowledge_hint(
                    &knowledge_index_path,
                    &knowledge_hints_path,
                    session_id,
                    &knowledge_parts,
                )
                || edit_needs_check();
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

fn delegate_advisory_to_bun(
    config: Option<&str>,
    script: &str,
    extra_args: &[&str],
    raw_stdin: &str,
) -> ! {
    let bun = env::var("CC_BUN_BIN").unwrap_or_else(|_| "bun".to_string());
    let mut cmd = Command::new(&bun);
    cmd.arg("--no-env-file");
    if let Some(cfg) = config {
        cmd.arg(format!("--config={cfg}"));
    }
    cmd.arg(script);
    for arg in extra_args {
        cmd.arg(arg);
    }
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit());
    match cmd.spawn() {
        Ok(mut child) => {
            if let Some(mut stdin) = child.stdin.take() {
                let _ = stdin.write_all(raw_stdin.as_bytes());
            }
            let code = child.wait().ok().and_then(|s| s.code()).unwrap_or(0);
            process::exit(code);
        }
        Err(err) => {
            eprintln!("[engine-core] failed to delegate advisory hook to {bun}: {err}");
            process::exit(0);
        }
    }
}

fn cmd_verify_hooks(args: &[String]) {
    let mut config: Option<String> = None;
    let mut script: Option<String> = None;
    for a in args {
        if let Some(v) = a.strip_prefix("--config=") {
            config = Some(v.to_string());
        } else if a.ends_with(".ts") {
            script = Some(a.clone());
        }
    }
    let claude_dir = claude_home_dir();
    if verify_hooks::is_clean_verify_hooks(&claude_dir) {
        return;
    }
    if let Some(sc) = script.as_deref() {
        delegate_advisory_to_bun(config.as_deref(), sc, &[], "");
    }
    process::exit(1);
}

fn cmd_agent_priority(args: &[String]) {
    let mut config: Option<String> = None;
    let mut script: Option<String> = None;
    let mut action: Option<String> = None;
    for a in args {
        if let Some(v) = a.strip_prefix("--config=") {
            config = Some(v.to_string());
        } else if a.ends_with(".ts") {
            script = Some(a.clone());
        } else if action.is_none() {
            action = Some(a.clone());
        }
    }
    let action_str = action.as_deref().unwrap_or("");
    let raw = if action_str == "cap" {
        read_stdin_all()
    } else {
        String::new()
    };
    if agent_priority::is_fast_noop(action_str, &raw) {
        return;
    }
    if let Some(sc) = script.as_deref() {
        let extra: Vec<&str> = if action_str.is_empty() {
            Vec::new()
        } else {
            vec![action_str]
        };
        delegate_advisory_to_bun(config.as_deref(), sc, &extra, &raw);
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
        "verify-hooks" => cmd_verify_hooks(&args[1..]),
        "agent-priority" => cmd_agent_priority(&args[1..]),
        "--version" | "version" => {
            println!("engine-core {}", env!("CARGO_PKG_VERSION"));
        }
        _ => {
            eprintln!(
                "Usage: engine-core <codemap|mcp|safety-net|freeze-guard|dispatch|verify-hooks|agent-priority|version> [args]"
            );
            process::exit(if sub == "--help" || sub == "-h" { 0 } else { 1 });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    fn make_temp_dir(label: &str) -> PathBuf {
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let base = env::temp_dir();
        let pid = process::id();
        for _ in 0..1000 {
            let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            let dir = base.join(format!("engine-core-test-{label}-{pid}-{nanos}-{seq}"));
            match fs::create_dir(&dir) {
                Ok(()) => return dir,
                Err(err) if err.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(err) => panic!("create temp dir {}: {err}", dir.display()),
            }
        }
        panic!("failed to allocate unique temp dir for {label}");
    }

    fn parse_json(raw: &str) -> Value {
        engine_core::json::parse(raw).expect("valid test json")
    }

    #[test]
    fn stop_words_and_generic_tokens_are_strictly_sorted() {
        assert_eq!(KNOWLEDGE_STOP_WORDS.len(), 27);
        assert!(KNOWLEDGE_STOP_WORDS.windows(2).all(|w| w[0] < w[1]));
        assert_eq!(KNOWLEDGE_GENERIC_TOKENS.len(), 41);
        assert!(KNOWLEDGE_GENERIC_TOKENS.windows(2).all(|w| w[0] < w[1]));
    }

    #[test]
    fn edit_applies_once_handles_empty_unique_ambiguous_missing_and_oversized() {
        let dir = make_temp_dir("edit");
        let regular = dir.join("a.ts");
        fs::write(&regular, "const alpha = 1;\nconst beta = 1;\n").expect("write regular");

        // Empty old_string on regular file returns true without reading contents.
        assert!(edit_applies_once(&regular, ""));
        // Empty old_string on missing file returns false so Bun blocks missing target.
        assert!(!edit_applies_once(&dir.join("missing.ts"), ""));
        // Directory is not a regular file.
        assert!(!edit_applies_once(&dir, ""));

        // Unique match -> true; 0 matches -> false; 2 matches -> false.
        assert!(edit_applies_once(&regular, "const alpha = 1;"));
        assert!(!edit_applies_once(&regular, "const gamma = 1;"));
        assert!(!edit_applies_once(&regular, "= 1;"));

        // Non-UTF-8 file delegates to Bun.
        let binary = dir.join("bin.ts");
        fs::write(&binary, [0xff, 0xfe, b'a', b'b']).expect("write binary");
        assert!(!edit_applies_once(&binary, "ab"));

        // Oversized (> 4 MiB) file delegates for non-empty old_string, stays fast for empty.
        let huge = dir.join("huge.ts");
        let mut huge_data = vec![b'x'; (MAX_EDIT_CHECK_BYTES as usize) + 64];
        huge_data[0..6].copy_from_slice(b"needle");
        fs::write(&huge, &huge_data).expect("write huge");
        assert!(!edit_applies_once(&huge, "needle"));
        assert!(edit_applies_once(&huge, ""));

        // Exact 4 MiB file is still checked natively.
        let exact = dir.join("exact.ts");
        let mut exact_data = vec![b'x'; MAX_EDIT_CHECK_BYTES as usize];
        exact_data[0..6].copy_from_slice(b"needle");
        fs::write(&exact, &exact_data).expect("write exact");
        assert!(edit_applies_once(&exact, "needle"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn edit_applies_once_does_not_block_on_fifo() {
        let dir = make_temp_dir("fifo");
        let fifo = dir.join("pipe.ts");
        let status = Command::new("mkfifo")
            .arg(&fifo)
            .status()
            .expect("spawn mkfifo");
        assert!(status.success());
        assert!(!edit_applies_once(&fifo, "a"));
        assert!(!edit_applies_once(&fifo, ""));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn parse_iso8601_millis_matches_utc_and_offsets() {
        assert_eq!(parse_iso8601_millis("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(parse_iso8601_millis("1970-01-01T00:00:00.5Z"), Some(500));
        assert_eq!(parse_iso8601_millis("1970-01-01T00:00:00.12Z"), Some(120));
        assert_eq!(
            parse_iso8601_millis("1970-01-01T00:00:00.123456Z"),
            Some(123)
        );
        assert_eq!(
            parse_iso8601_millis("2026-12-26T16:00:00+02:00"),
            parse_iso8601_millis("2026-12-26T14:00:00Z")
        );
        assert_eq!(
            parse_iso8601_millis("2026-12-26T11:00:00-03:00"),
            parse_iso8601_millis("2026-12-26T14:00:00Z")
        );
        // Leap day valid in 2024, invalid in 2025.
        assert!(parse_iso8601_millis("2024-02-29T12:34:56.789Z").is_some());
        assert_eq!(parse_iso8601_millis("2025-02-29T00:00:00Z"), None);
        // Invalid shapes.
        assert_eq!(parse_iso8601_millis("not-a-date"), None);
        assert_eq!(parse_iso8601_millis("2026-13-01T00:00:00Z"), None);
        assert_eq!(parse_iso8601_millis("2026-12-26T25:00:00Z"), None);
        assert_eq!(parse_iso8601_millis("2026-12-26T12:00:00Zextra"), None);
    }

    #[test]
    fn validates_knowledge_repo_strictly() {
        assert!(is_valid_knowledge_repo("darkroomengineering/team-knowledge"));
        assert!(is_valid_knowledge_repo("org.1/repo_2-3"));
        assert!(!is_valid_knowledge_repo(""));
        assert!(!is_valid_knowledge_repo("only-owner"));
        assert!(!is_valid_knowledge_repo("a/b/c"));
        assert!(!is_valid_knowledge_repo("./repo"));
        assert!(!is_valid_knowledge_repo("../repo"));
        assert!(!is_valid_knowledge_repo("owner/."));
        assert!(!is_valid_knowledge_repo("owner/.."));
        assert!(!is_valid_knowledge_repo("owner/repo name"));
    }

    #[test]
    fn knowledge_prefilter_enforces_source_ttl_schema_and_scoring() {
        let now_ms = parse_iso8601_millis("2026-12-26T14:00:00.000Z").unwrap();
        let src = "github.com/org/knowledge";

        let index = parse_json(
            r#"{
              "source": "github.com/org/knowledge",
              "checkedAt": "2026-12-26T12:00:00.000Z",
              "notes": [
                {
                  "name": "nextjs-cache-revalidation",
                  "kind": "gotcha",
                  "tags": ["nextjs", "revalidation", "isr"],
                  "hook": "Always pass revalidateTag with profile"
                },
                {
                  "name": "react-hooks-rules",
                  "kind": "pattern",
                  "tags": ["react", "hooks", "css"],
                  "hook": "Follow rules of hooks"
                }
              ]
            }"#,
        );

        // Non-matching command stays native (false).
        assert!(!knowledge_index_may_match(&index, src, now_ms, &["git status -sb"]));

        // Mismatched source stays native.
        assert!(!knowledge_index_may_match(
            &index,
            "github.com/other/knowledge",
            now_ms,
            &["isr"]
        ));

        // Stale (> 6h) or future checkedAt stays native.
        let six_hours_later = now_ms + KNOWLEDGE_INDEX_TTL_MS;
        assert!(!knowledge_index_may_match(&index, src, six_hours_later, &["isr"]));
        let earlier = parse_iso8601_millis("2026-12-26T11:59:59.000Z").unwrap();
        assert!(!knowledge_index_may_match(&index, src, earlier, &["isr"]));

        // Generic tokens alone score 1 + 1 = 2 < 3 -> stay native.
        assert!(!knowledge_index_may_match(&index, src, now_ms, &["react hooks"]));

        // Generic (1) + slug-only (2) = 3 -> delegate.
        assert!(knowledge_index_may_match(&index, src, now_ms, &["nextjs cache"]));

        // Curated non-generic tag scores 3 even when also in slug -> delegate.
        assert!(knowledge_index_may_match(&index, src, now_ms, &["revalidation"]));
        assert!(knowledge_index_may_match(&index, src, now_ms, &["src/isr.ts", ""]));

        // Trailing-'s' singular matching: "hooks" -> "hook" (1) + "rules" -> "rule" (2) = 3.
        assert!(knowledge_index_may_match(&index, src, now_ms, &["hook rule"]));
        // 3-char "css" does NOT strip trailing 's' to "cs".
        assert!(!knowledge_index_may_match(&index, src, now_ms, &["react cs"]));

        // Whole-word boundaries: substrings inside words do NOT match.
        assert!(!knowledge_index_may_match(&index, src, now_ms, &["revalidations_extra"]));
        assert!(!knowledge_index_may_match(&index, src, now_ms, &["misread"]));

        // Haystack capped at 20,000 chars: token only past cap does not match.
        let mut long_hay = "x ".repeat(10_005);
        long_hay.push_str("isr");
        assert!(!knowledge_index_may_match(&index, src, now_ms, &[&long_hay]));

        // Non-ASCII token in a note delegates conservatively.
        let non_ascii_index = parse_json(
            r#"{
              "source": "github.com/org/knowledge",
              "checkedAt": "2026-12-26T12:00:00.000Z",
              "notes": [
                {
                  "name": "cafe-note",
                  "kind": "note",
                  "tags": ["café"],
                  "hook": "Non-ASCII tag"
                }
              ]
            }"#,
        );
        assert!(knowledge_index_may_match(
            &non_ascii_index,
            src,
            now_ms,
            &["git status -sb"]
        ));
        // Empty/whitespace haystack returns false even with non-ASCII tags.
        assert!(!knowledge_index_may_match(&non_ascii_index, src, now_ms, &["   "]));

        // Empty notes or invalid note shape stays native.
        let empty_notes = parse_json(
            r#"{"source":"github.com/org/knowledge","checkedAt":"2026-12-26T12:00:00.000Z","notes":[]}"#,
        );
        assert!(!knowledge_index_may_match(&empty_notes, src, now_ms, &["isr"]));
        let bad_shape = parse_json(
            r#"{"source":"github.com/org/knowledge","checkedAt":"2026-12-26T12:00:00.000Z","notes":[{"name":"isr"}]}"#,
        );
        assert!(!knowledge_index_may_match(&bad_shape, src, now_ms, &["isr"]));
    }

    #[test]
    fn whole_word_match_handles_overlapping_occurrences() {
        assert!(whole_word_match("a-a", "ba-a-a "));
        assert!(!whole_word_match("a-a", "ba-ab"));
    }

    #[test]
    fn fast_safe_edit_path_allows_json_and_toml_outside_tests() {
        assert!(is_fast_safe_edit_path("package.json"));
        assert!(is_fast_safe_edit_path("Cargo.toml"));
        assert!(is_fast_safe_edit_path("src/config/settings.json"));
        assert!(is_fast_safe_edit_path("crates/engine-core/Cargo.toml"));
        assert!(!is_fast_safe_edit_path("package.test.ts"));
        assert!(!is_fast_safe_edit_path("package.test.json"));
        assert!(!is_fast_safe_edit_path("foo.spec.toml"));
        assert!(!is_fast_safe_edit_path("tests/fixture.json"));
        assert!(!is_fast_safe_edit_path("__tests__/config.toml"));
        assert!(!is_fast_safe_edit_path("e2e/data.json"));
        assert!(!is_fast_safe_edit_path("test_utils.py"));
        assert!(!is_fast_safe_edit_path("user_test.go"));
    }

    #[test]
    fn safe_session_id_matches_ts_contract() {
        assert!(is_safe_session_id("session-1_a.b"));
        assert!(!is_safe_session_id(""));
        assert!(!is_safe_session_id(".hidden"));
        assert!(!is_safe_session_id("../escape"));
        assert!(!is_safe_session_id("has space"));
        assert!(!is_safe_session_id(&"a".repeat(129)));
        assert!(is_safe_session_id(&"a".repeat(128)));
    }

    #[test]
    fn knowledge_index_file_loader_bounds_size_and_handles_corrupt_json() {
        let dir = make_temp_dir("kidx");
        let now_ms = parse_iso8601_millis("2026-12-26T14:00:00.000Z").unwrap();
        let src = "github.com/org/knowledge";
        let missing_hints = dir.join("missing-hints.json");

        // Missing file -> false.
        assert!(!may_emit_knowledge_hint_for_source(
            &dir.join("missing.json"),
            &missing_hints,
            "sess-1",
            src,
            now_ms,
            &["isr"]
        ));

        // Malformed JSON -> false (matches JS readState returning null).
        let bad_json = dir.join("bad.json");
        fs::write(&bad_json, "{not valid json").expect("write bad json");
        assert!(!may_emit_knowledge_hint_for_source(
            &bad_json,
            &missing_hints,
            "sess-1",
            src,
            now_ms,
            &["isr"]
        ));

        // Oversized (> 2 MiB) -> true (delegates to Bun to preserve parity).
        let huge_json = dir.join("huge.json");
        fs::write(&huge_json, vec![b' '; (MAX_KNOWLEDGE_INDEX_BYTES as usize) + 32])
            .expect("write huge json");
        assert!(may_emit_knowledge_hint_for_source(
            &huge_json,
            &missing_hints,
            "sess-1",
            src,
            now_ms,
            &["isr"]
        ));
        assert!(may_emit_knowledge_hint_for_source(
            &huge_json,
            &missing_hints,
            "sess-1",
            src,
            now_ms,
            &["git status -sb"]
        ));

        // Valid file -> matches / skips accurately.
        let good_json = dir.join("good.json");
        fs::write(
            &good_json,
            r#"{"source":"github.com/org/knowledge","checkedAt":"2026-12-26T13:00:00.000Z","notes":[{"name":"isr-note","kind":"gotcha","tags":["isr"],"hook":"Watch ISR"},{"name":"turso-note","kind":"gotcha","tags":["turso"],"hook":"Watch Turso"}]}"#,
        )
        .expect("write good json");
        assert!(may_emit_knowledge_hint_for_source(
            &good_json,
            &missing_hints,
            "sess-1",
            src,
            now_ms,
            &["isr"]
        ));
        assert!(!may_emit_knowledge_hint_for_source(
            &good_json,
            &missing_hints,
            "sess-1",
            src,
            now_ms,
            &["git status -sb"]
        ));

        // Shown hints in knowledge-hints.json skip already-shown notes for that session,
        // while still delegating for other sessions or non-shown notes.
        let hints_json = dir.join("knowledge-hints.json");
        fs::write(&hints_json, r#"{"sessions":{"sess-1":["isr-note"]}}"#)
            .expect("write hints json");
        assert!(!may_emit_knowledge_hint_for_source(
            &good_json,
            &hints_json,
            "sess-1",
            src,
            now_ms,
            &["isr"]
        ));
        assert!(may_emit_knowledge_hint_for_source(
            &good_json,
            &hints_json,
            "sess-2",
            src,
            now_ms,
            &["isr"]
        ));
        assert!(may_emit_knowledge_hint_for_source(
            &good_json,
            &hints_json,
            "sess-1",
            src,
            now_ms,
            &["isr turso"]
        ));

        // Corrupted or invalid-shape hints JSON conservatively delegates to Bun.
        let bad_hints = dir.join("bad-hints.json");
        fs::write(&bad_hints, "{corrupt").expect("write bad hints");
        assert!(may_emit_knowledge_hint_for_source(
            &good_json,
            &bad_hints,
            "sess-1",
            src,
            now_ms,
            &["isr"]
        ));
        let bad_shape_hints = dir.join("bad-shape-hints.json");
        fs::write(
            &bad_shape_hints,
            r#"{"sessions":{"sess-1":["isr-note"],"other":"not-an-array"}}"#,
        )
        .expect("write bad shape hints");
        assert!(may_emit_knowledge_hint_for_source(
            &good_json,
            &bad_shape_hints,
            "sess-1",
            src,
            now_ms,
            &["isr"]
        ));

        let _ = fs::remove_dir_all(&dir);
    }
}
