//! Conservative native fast-path predicates for Engine hook events.
//!
//! Every function in this module returns `true` ONLY when it is guaranteed that
//! every Bun handler registered for the event would exit 0 silently with zero
//! stdout, zero stderr, zero side effects, and zero state mutations. Any
//! uncertain, malformed, boundary, or advisory case returns `false` so
//! `engine-core dispatch` delegates cleanly to Bun.

use crate::json::Value;
use std::env;
use std::fs;
use std::io::{ErrorKind, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_COMPOUND_CMD_BYTES: usize = 4096;
const MAX_COMPOUND_STAGES: usize = 16;

const TRANSCRIPT_FAST_TAIL_BYTES: u64 = 64 * 1024;
const COLD_RESEND_MIN_TOKENS: f64 = 100_000.0;
const CACHE_TTL_5M_MS: i128 = 5 * 60_000;
const CACHE_TTL_1H_MS: i128 = 60 * 60_000;
const BOUNDARY_SAFETY_MARGIN_MS: i128 = 5_000;

const FIVE_HOUR_ELEVATED: f64 = 60.0;
const SEVEN_DAY_ELEVATED: f64 = 65.0;
const RATE_LIMITS_STALE_MS: f64 = 10.0 * 60_000.0;
const MAX_STATE_FILE_BYTES: u64 = 1024 * 1024;
const MAX_SENTINEL_BYTES: u64 = 2 * 1024 * 1024;

// ---------------------------------------------------------------------------
// 1. PreToolUse compound safe Bash + pipe-sink fast-path
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
struct ParsedToken {
    text: String,
    quoted: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ParsedStage {
    tokens: Vec<ParsedToken>,
    piped_in: bool,
}

#[inline]
fn is_forbidden_compound_byte(b: u8) -> bool {
    if b < 0x20 && b != b' ' && b != b'\t' {
        return true;
    }
    matches!(
        b,
        0x7f | b'$'
            | b'`'
            | b'\\'
            | b'>'
            | b'<'
            | b'('
            | b')'
            | b'{'
            | b'}'
            | b'#'
            | b'!'
            | b'*'
            | b'?'
            | b'['
            | b']'
            | b'~'
    )
}

fn contains_secret_or_dotenvx_mention(cmd: &str) -> bool {
    let lower = cmd.to_ascii_lowercase();
    lower.contains(".env") || lower.contains("dotenvx")
}

fn quoted_token_has_risky_content(text: &str) -> bool {
    if text.bytes().any(|b| matches!(b, b';' | b'&' | b'|')) {
        return true;
    }
    let lower = text.to_ascii_lowercase();
    lower
        .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
        .any(|word| {
            matches!(
                word,
                "rm" | "git"
                    | "gh"
                    | "find"
                    | "xargs"
                    | "pkill"
                    | "killall"
                    | "fuser"
                    | "lsof"
                    | "dotenvx"
            )
        })
}

/// Split a shell command without expansions/redirects/globs into list/pipe stages.
/// Returns `None` on any forbidden character, unterminated quote, dangling or
/// invalid operator (`&`, `&&&`, `|||`), empty stage, or stage count above cap.
fn parse_safe_compound_stages(cmd: &str) -> Option<Vec<ParsedStage>> {
    let trimmed = cmd.trim();
    if trimmed.is_empty() {
        return Some(Vec::new());
    }
    if trimmed.len() > MAX_COMPOUND_CMD_BYTES {
        return None;
    }
    if trimmed.contains('\u{2028}') || trimmed.contains('\u{2029}') {
        return None;
    }
    let bytes = trimmed.as_bytes();
    if bytes.iter().any(|&b| is_forbidden_compound_byte(b)) {
        return None;
    }

    let mut stages: Vec<ParsedStage> = Vec::new();
    let mut cur_tokens: Vec<ParsedToken> = Vec::new();
    let mut cur_text = String::new();
    let mut in_token = false;
    let mut token_quoted = false;
    let mut quote: Option<u8> = None;
    let mut next_piped_in = false;
    let mut i = 0usize;

    let flush_token = |in_token: &mut bool,
                       cur_text: &mut String,
                       token_quoted: &mut bool,
                       cur_tokens: &mut Vec<ParsedToken>| {
        if *in_token {
            cur_tokens.push(ParsedToken {
                text: std::mem::take(cur_text),
                quoted: *token_quoted,
            });
            *in_token = false;
            *token_quoted = false;
        }
    };

    while i < bytes.len() {
        let b = bytes[i];
        if let Some(q) = quote {
            if b == q {
                quote = None;
            } else {
                // Safe because we only split on ASCII delimiters and `trimmed` is valid UTF-8.
                let ch = trimmed[i..].chars().next()?;
                cur_text.push(ch);
                i += ch.len_utf8();
                continue;
            }
            i += 1;
            continue;
        }

        match b {
            b'\'' | b'"' => {
                quote = Some(b);
                in_token = true;
                token_quoted = true;
                i += 1;
            }
            b' ' | b'\t' => {
                flush_token(
                    &mut in_token,
                    &mut cur_text,
                    &mut token_quoted,
                    &mut cur_tokens,
                );
                i += 1;
            }
            b';' => {
                flush_token(
                    &mut in_token,
                    &mut cur_text,
                    &mut token_quoted,
                    &mut cur_tokens,
                );
                if cur_tokens.is_empty() || stages.len() >= MAX_COMPOUND_STAGES {
                    return None;
                }
                stages.push(ParsedStage {
                    tokens: std::mem::take(&mut cur_tokens),
                    piped_in: next_piped_in,
                });
                next_piped_in = false;
                i += 1;
            }
            b'&' => {
                if bytes.get(i + 1) != Some(&b'&') || bytes.get(i + 2) == Some(&b'&') {
                    return None;
                }
                flush_token(
                    &mut in_token,
                    &mut cur_text,
                    &mut token_quoted,
                    &mut cur_tokens,
                );
                if cur_tokens.is_empty() || stages.len() >= MAX_COMPOUND_STAGES {
                    return None;
                }
                stages.push(ParsedStage {
                    tokens: std::mem::take(&mut cur_tokens),
                    piped_in: next_piped_in,
                });
                next_piped_in = false;
                i += 2;
            }
            b'|' => {
                flush_token(
                    &mut in_token,
                    &mut cur_text,
                    &mut token_quoted,
                    &mut cur_tokens,
                );
                if cur_tokens.is_empty() || stages.len() >= MAX_COMPOUND_STAGES {
                    return None;
                }
                if bytes.get(i + 1) == Some(&b'|') {
                    if bytes.get(i + 2) == Some(&b'|') {
                        return None;
                    }
                    stages.push(ParsedStage {
                        tokens: std::mem::take(&mut cur_tokens),
                        piped_in: next_piped_in,
                    });
                    next_piped_in = false;
                    i += 2;
                } else {
                    stages.push(ParsedStage {
                        tokens: std::mem::take(&mut cur_tokens),
                        piped_in: next_piped_in,
                    });
                    next_piped_in = true;
                    i += 1;
                }
            }
            _ => {
                let ch = trimmed[i..].chars().next()?;
                cur_text.push(ch);
                in_token = true;
                i += ch.len_utf8();
            }
        }
    }

    if quote.is_some() {
        return None;
    }
    flush_token(
        &mut in_token,
        &mut cur_text,
        &mut token_quoted,
        &mut cur_tokens,
    );
    // Reject trailing `&&`, `||`, `;`, `|` with no following command stage.
    if cur_tokens.is_empty() || stages.len() >= MAX_COMPOUND_STAGES {
        return None;
    }
    stages.push(ParsedStage {
        tokens: cur_tokens,
        piped_in: next_piped_in,
    });

    for stage in &stages {
        if stage.tokens.first().is_some_and(|t| t.quoted) {
            return None;
        }
        if stage
            .tokens
            .iter()
            .any(|t| t.quoted && quoted_token_has_risky_content(&t.text))
        {
            return None;
        }
    }

    Some(stages)
}

fn is_fast_safe_bash_argv(argv: &[&str]) -> bool {
    let Some(&prog) = argv.first() else {
        return true;
    };
    let rest = &argv[1..];
    match prog {
        "pwd" | "ls" | "true" | "false" | "which" | "whoami" | "uname" | "date" | "wc" => true,
        "git" => match rest.first().copied() {
            Some("status" | "diff" | "log" | "rev-parse" | "show" | "ls-files") => {
                !rest[1..].iter().any(|a| {
                    *a == "-c"
                        || *a == "--ext-diff"
                        || *a == "--textconv"
                        || *a == "--output"
                        || a.starts_with("--output=")
                        || a.starts_with("--exec")
                        || *a == "--config-env"
                        || a.starts_with("--config-env=")
                        || *a == "--no-index"
                })
            }
            Some("branch") => rest == ["branch", "--show-current"],
            _ => false,
        },
        "bun" => {
            matches!(rest.first().copied(), Some("test" | "check"))
                || (rest.first().copied() == Some("run")
                    && matches!(rest.get(1).copied(), Some("typecheck" | "lint" | "test"))
                    && rest.len() == 2)
        }
        "cargo" => {
            matches!(
                rest.first().copied(),
                Some("test" | "build" | "check" | "clippy" | "fmt")
            ) && !rest[1..].iter().any(|a| a.starts_with("--config"))
        }
        _ => false,
    }
}

fn is_ascii_digits(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
}

fn is_tail_count_spec(s: &str) -> bool {
    let digits = s.strip_prefix('+').unwrap_or(s);
    is_ascii_digits(digits)
}

fn is_cut_range_list(s: &str) -> bool {
    !s.is_empty()
        && s.bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b',' | b'-'))
        && s.bytes().any(|b| b.is_ascii_digit())
}

fn is_sort_key_spec(s: &str) -> bool {
    !s.is_empty()
        && s.bytes().all(|b| {
            b.is_ascii_digit()
                || matches!(
                    b,
                    b'.' | b',' | b'b' | b'd' | b'f' | b'g' | b'h' | b'i' | b'M' | b'n' | b'r'
                        | b'R' | b'V'
                )
        })
        && s.bytes().any(|b| b.is_ascii_digit())
}

/// Pipe-sink stages allowed strictly AFTER `|`: read stdin only, zero file
/// operands, and zero output-writing options (`-o`, `--output`, `--files0-from`).
fn is_fast_safe_pipe_sink_argv(argv: &[&str]) -> bool {
    let Some(&prog) = argv.first() else {
        return false;
    };
    let args = &argv[1..];
    match prog {
        "head" | "tail" => {
            let allow_plus = prog == "tail";
            let valid_count = |s: &str| {
                if allow_plus {
                    is_tail_count_spec(s)
                } else {
                    is_ascii_digits(s)
                }
            };
            let mut i = 0;
            while i < args.len() {
                let a = args[i];
                if matches!(a, "-n" | "--lines" | "-c" | "--bytes") {
                    let Some(val) = args.get(i + 1) else {
                        return false;
                    };
                    if !valid_count(val) {
                        return false;
                    }
                    i += 2;
                } else if let Some(val) = a
                    .strip_prefix("-n")
                    .or_else(|| a.strip_prefix("-c"))
                    .or_else(|| a.strip_prefix("--lines="))
                    .or_else(|| a.strip_prefix("--bytes="))
                {
                    if !valid_count(val) {
                        return false;
                    }
                    i += 1;
                } else if let Some(digits) = a.strip_prefix('-') {
                    if is_ascii_digits(digits)
                        || matches!(
                            a,
                            "-q" | "--quiet"
                                | "--silent"
                                | "-v"
                                | "--verbose"
                                | "-z"
                                | "--zero-terminated"
                        )
                        || (prog == "tail" && a == "-r")
                    {
                        i += 1;
                    } else {
                        return false;
                    }
                } else {
                    return false;
                }
            }
            true
        }
        "wc" => args.iter().all(|a| {
            matches!(
                *a,
                "--lines" | "--words" | "--bytes" | "--chars" | "--max-line-length"
            ) || a
                .strip_prefix('-')
                .is_some_and(|flags| {
                    !flags.is_empty()
                        && flags
                            .bytes()
                            .all(|b| matches!(b, b'l' | b'w' | b'c' | b'm' | b'L'))
                })
        }),
        "sort" => {
            let mut i = 0;
            while i < args.len() {
                let a = args[i];
                if matches!(a, "-k" | "--key") {
                    let Some(val) = args.get(i + 1) else {
                        return false;
                    };
                    if !is_sort_key_spec(val) {
                        return false;
                    }
                    i += 2;
                } else if let Some(val) = a.strip_prefix("-k").or_else(|| a.strip_prefix("--key="))
                {
                    if !is_sort_key_spec(val) {
                        return false;
                    }
                    i += 1;
                } else if matches!(a, "-t" | "--field-separator") {
                    let Some(val) = args.get(i + 1) else {
                        return false;
                    };
                    if val.is_empty() {
                        return false;
                    }
                    i += 2;
                } else if let Some(val) = a
                    .strip_prefix("-t")
                    .or_else(|| a.strip_prefix("--field-separator="))
                {
                    if val.is_empty() {
                        return false;
                    }
                    i += 1;
                } else if matches!(
                    a,
                    "--reverse"
                        | "--numeric-sort"
                        | "--general-numeric-sort"
                        | "--human-numeric-sort"
                        | "--unique"
                        | "--ignore-case"
                        | "--ignore-leading-blanks"
                        | "--dictionary-order"
                        | "--version-sort"
                        | "--stable"
                        | "--zero-terminated"
                ) {
                    i += 1;
                } else if let Some(flags) = a.strip_prefix('-') {
                    if !flags.is_empty()
                        && !flags.starts_with('-')
                        && flags.bytes().all(|b| {
                            matches!(
                                b,
                                b'b' | b'd'
                                    | b'f'
                                    | b'g'
                                    | b'h'
                                    | b'i'
                                    | b'M'
                                    | b'n'
                                    | b'r'
                                    | b'R'
                                    | b's'
                                    | b'u'
                                    | b'V'
                                    | b'z'
                            )
                        })
                    {
                        i += 1;
                    } else {
                        return false;
                    }
                } else {
                    return false;
                }
            }
            true
        }
        "uniq" => {
            let mut i = 0;
            while i < args.len() {
                let a = args[i];
                if matches!(
                    a,
                    "-f" | "--skip-fields" | "-s" | "--skip-chars" | "-w" | "--check-chars"
                ) {
                    let Some(val) = args.get(i + 1) else {
                        return false;
                    };
                    if !is_ascii_digits(val) {
                        return false;
                    }
                    i += 2;
                } else if let Some(val) = a
                    .strip_prefix("-f")
                    .or_else(|| a.strip_prefix("-s"))
                    .or_else(|| a.strip_prefix("-w"))
                    .or_else(|| a.strip_prefix("--skip-fields="))
                    .or_else(|| a.strip_prefix("--skip-chars="))
                    .or_else(|| a.strip_prefix("--check-chars="))
                {
                    if !is_ascii_digits(val) {
                        return false;
                    }
                    i += 1;
                } else if matches!(
                    a,
                    "--count"
                        | "--repeated"
                        | "--all-repeated"
                        | "--ignore-case"
                        | "--unique"
                        | "--zero-terminated"
                ) {
                    i += 1;
                } else if let Some(flags) = a.strip_prefix('-') {
                    if !flags.is_empty()
                        && !flags.starts_with('-')
                        && flags
                            .bytes()
                            .all(|b| matches!(b, b'c' | b'd' | b'D' | b'i' | b'u' | b'z'))
                    {
                        i += 1;
                    } else {
                        return false;
                    }
                } else {
                    return false;
                }
            }
            true
        }
        "cut" => {
            let mut i = 0;
            while i < args.len() {
                let a = args[i];
                if matches!(a, "-d" | "--delimiter" | "--output-delimiter") {
                    let Some(val) = args.get(i + 1) else {
                        return false;
                    };
                    if val.is_empty() {
                        return false;
                    }
                    i += 2;
                } else if let Some(val) = a
                    .strip_prefix("-d")
                    .or_else(|| a.strip_prefix("--delimiter="))
                    .or_else(|| a.strip_prefix("--output-delimiter="))
                {
                    if val.is_empty() {
                        return false;
                    }
                    i += 1;
                } else if matches!(a, "-f" | "--fields" | "-c" | "--characters" | "-b" | "--bytes")
                {
                    let Some(val) = args.get(i + 1) else {
                        return false;
                    };
                    if !is_cut_range_list(val) {
                        return false;
                    }
                    i += 2;
                } else if let Some(val) = a
                    .strip_prefix("-f")
                    .or_else(|| a.strip_prefix("-c"))
                    .or_else(|| a.strip_prefix("-b"))
                    .or_else(|| a.strip_prefix("--fields="))
                    .or_else(|| a.strip_prefix("--characters="))
                    .or_else(|| a.strip_prefix("--bytes="))
                {
                    if !is_cut_range_list(val) {
                        return false;
                    }
                    i += 1;
                } else if matches!(
                    a,
                    "-s" | "--only-delimited" | "-n" | "--complement" | "-z" | "--zero-terminated"
                ) {
                    i += 1;
                } else {
                    return false;
                }
            }
            true
        }
        _ => false,
    }
}

/// True iff `cmd` is a single or compound (`&&`, `||`, `;`, `|`) safe Bash command
/// with zero expansions, zero redirects, zero subshells, zero globs, and zero
/// safety-net / test-protect / config-guard / visual-proof / linear-gate /
/// sync-reminder triggers.
pub fn is_fast_safe_compound_bash(cmd: &str) -> bool {
    if cmd.trim().is_empty() {
        return true;
    }
    if contains_secret_or_dotenvx_mention(cmd) {
        return false;
    }
    let Some(stages) = parse_safe_compound_stages(cmd) else {
        return false;
    };
    stages.iter().all(|stage| {
        let argv: Vec<&str> = stage.tokens.iter().map(|t| t.text.as_str()).collect();
        if stage.piped_in {
            is_fast_safe_pipe_sink_argv(&argv)
        } else {
            is_fast_safe_bash_argv(&argv)
        }
    })
}

// ---------------------------------------------------------------------------
// 2. Shared helpers (regular file open, SHA-256, ISO-8601, session id)
// ---------------------------------------------------------------------------

enum RegularFileOpen {
    Opened(fs::File, fs::Metadata),
    NotFound,
    PermissionDenied,
    Other,
}

fn open_regular_file(path: &Path) -> RegularFileOpen {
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
        } else if !path.exists() {
            return RegularFileOpen::NotFound;
        } else if !path.is_file() {
            return RegularFileOpen::Other;
        }
    }
    #[cfg(not(unix))]
    {
        if !path.exists() {
            return RegularFileOpen::NotFound;
        }
        if !path.is_file() {
            return RegularFileOpen::Other;
        }
    }

    match opts.open(path) {
        Ok(file) => match file.metadata() {
            Ok(meta) if meta.is_file() => RegularFileOpen::Opened(file, meta),
            _ => RegularFileOpen::Other,
        },
        Err(err) if err.kind() == ErrorKind::NotFound => RegularFileOpen::NotFound,
        Err(err) if err.kind() == ErrorKind::PermissionDenied => RegularFileOpen::PermissionDenied,
        Err(_) => RegularFileOpen::Other,
    }
}

enum ReadJsonFile {
    Missing,
    Parsed(Value),
    Unusable,
}

fn read_json_file_bounded(path: &Path, max_bytes: u64) -> ReadJsonFile {
    let (file, meta) = match open_regular_file(path) {
        RegularFileOpen::Opened(f, m) => (f, m),
        RegularFileOpen::NotFound => return ReadJsonFile::Missing,
        RegularFileOpen::PermissionDenied | RegularFileOpen::Other => return ReadJsonFile::Unusable,
    };
    if meta.len() > max_bytes {
        return ReadJsonFile::Unusable;
    }
    let mut buf = Vec::with_capacity((meta.len() as usize).min(max_bytes as usize));
    if file.take(max_bytes + 1).read_to_end(&mut buf).is_err() {
        return ReadJsonFile::Unusable;
    }
    if buf.len() as u64 > max_bytes {
        return ReadJsonFile::Unusable;
    }
    let Ok(text) = std::str::from_utf8(&buf) else {
        return ReadJsonFile::Unusable;
    };
    match crate::json::parse(text) {
        Ok(val) => ReadJsonFile::Parsed(val),
        Err(_) => ReadJsonFile::Unusable,
    }
}

fn now_unix_millis() -> Option<i128> {
    let dur = SystemTime::now().duration_since(UNIX_EPOCH).ok()?;
    Some(dur.as_millis() as i128)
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

fn parse_ascii_digits_u32(bytes: &[u8]) -> Option<u32> {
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
pub fn parse_iso8601_millis(input: &str) -> Option<i128> {
    let b = input.as_bytes();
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
    let year = parse_ascii_digits_u32(&b[0..4])? as i64;
    let month = parse_ascii_digits_u32(&b[5..7])?;
    let day = parse_ascii_digits_u32(&b[8..10])?;
    let hour = parse_ascii_digits_u32(&b[11..13])?;
    let minute = parse_ascii_digits_u32(&b[14..16])?;
    let second = parse_ascii_digits_u32(&b[17..19])?;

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
            let tz_hour = parse_ascii_digits_u32(b.get(pos..pos + 2)?)?;
            pos += 2;
            if b.get(pos) == Some(&b':') {
                pos += 1;
            }
            let tz_min = parse_ascii_digits_u32(b.get(pos..pos + 2)?)?;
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

/// Zero-dependency SHA-256 returning lowercase 64-char hex (matches `src/lib/platform.ts`).
pub fn sha256_hex(data: &[u8]) -> String {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];

    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut msg = Vec::with_capacity(((data.len() + 9 + 63) / 64) * 64);
    msg.extend_from_slice(data);
    msg.push(0x80);
    while (msg.len() % 64) != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in msg.chunks_exact(64) {
        let mut w = [0u32; 64];
        for (i, word) in chunk.chunks_exact(4).enumerate() {
            w[i] = u32::from_be_bytes([word[0], word[1], word[2], word[3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let t1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let t2 = s0.wrapping_add(maj);

            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(t1);
            d = c;
            c = b;
            b = a;
            a = t1.wrapping_add(t2);
        }

        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(hh);
    }

    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(64);
    for word in h {
        for byte in word.to_be_bytes() {
            out.push(HEX[(byte >> 4) as usize] as char);
            out.push(HEX[(byte & 0x0f) as usize] as char);
        }
    }
    out
}

/// Exact mirror of `isSafeSessionId` in `src/lib/session-ledger.ts`.
pub fn is_safe_session_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && !id.starts_with('.')
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

// ---------------------------------------------------------------------------
// 3. UserPromptSubmit native fast-path (cache-cold + quota-steer + escalate-model)
// ---------------------------------------------------------------------------

fn json_num_or_zero(val: Option<&Value>) -> f64 {
    match val.and_then(Value::as_f64) {
        Some(n) if n.is_finite() => n,
        _ => 0.0,
    }
}

fn transcript_is_warm_or_small(path: &Path, now_ms: i128) -> bool {
    let (mut file, meta) = match open_regular_file(path) {
        RegularFileOpen::Opened(f, m) => (f, m),
        RegularFileOpen::NotFound => return true,
        RegularFileOpen::PermissionDenied | RegularFileOpen::Other => return false,
    };

    let size = meta.len();
    if size == 0 {
        return true;
    }
    let start = size.saturating_sub(TRANSCRIPT_FAST_TAIL_BYTES);
    if start > 0 && file.seek(SeekFrom::Start(start)).is_err() {
        return false;
    }
    let mut buf = Vec::with_capacity((size - start) as usize);
    if file
        .take(TRANSCRIPT_FAST_TAIL_BYTES + 1)
        .read_to_end(&mut buf)
        .is_err()
    {
        return false;
    }
    let Ok(text) = std::str::from_utf8(&buf) else {
        // Mid-file UTF-8 cut at `start > 0`: drop bytes up to the first `\n`.
        if start == 0 {
            return false;
        }
        let Some(nl) = buf.iter().position(|&b| b == b'\n') else {
            return false;
        };
        let Ok(slice) = std::str::from_utf8(&buf[nl + 1..]) else {
            return false;
        };
        return scan_transcript_lines_warm(slice, false, now_ms);
    };

    scan_transcript_lines_warm(text, start == 0, now_ms)
}

fn scan_transcript_lines_warm(text: &str, read_full_file: bool, now_ms: i128) -> bool {
    let lines: Vec<&str> = text.split('\n').collect();
    let first = if read_full_file { 0 } else { 1 };
    for &line in lines[first..].iter().rev() {
        if line.contains("\"compact_boundary\"") {
            let Ok(entry) = crate::json::parse(line) else {
                return false;
            };
            if entry.get("type").and_then(Value::as_str) == Some("system")
                && entry.get("subtype").and_then(Value::as_str) == Some("compact_boundary")
            {
                return true;
            }
            continue;
        }
        if !line.contains("\"assistant\"") || !line.contains("\"usage\"") {
            continue;
        }
        let Ok(entry) = crate::json::parse(line) else {
            return false;
        };
        if entry.get("type").and_then(Value::as_str) != Some("assistant")
            || entry.get("isSidechain").and_then(Value::as_bool) == Some(true)
        {
            continue;
        }
        let Some(message) = entry.get("message").and_then(Value::as_object) else {
            continue;
        };
        let Some(usage) = message.get("usage").and_then(Value::as_object) else {
            continue;
        };
        let Some(model) = message.get("model").and_then(Value::as_str) else {
            continue;
        };
        if model.is_empty() || model.starts_with('<') {
            continue;
        }
        let Some(ts_str) = entry.get("timestamp").and_then(Value::as_str) else {
            continue;
        };
        // Unparseable timestamp on a real assistant usage entry -> delegate to Bun's Date.parse.
        let Some(ts_ms) = parse_iso8601_millis(ts_str) else {
            return false;
        };

        let tokens = json_num_or_zero(usage.get("input_tokens"))
            + json_num_or_zero(usage.get("cache_read_input_tokens"))
            + json_num_or_zero(usage.get("cache_creation_input_tokens"));
        if tokens == 0.0 {
            continue;
        }
        if tokens < COLD_RESEND_MIN_TOKENS {
            return true;
        }
        let only_5m = usage
            .get("cache_creation")
            .and_then(Value::as_object)
            .is_some_and(|tiers| {
                json_num_or_zero(tiers.get("ephemeral_5m_input_tokens")) > 0.0
                    && json_num_or_zero(tiers.get("ephemeral_1h_input_tokens")) == 0.0
            });
        let ttl_ms = if only_5m {
            CACHE_TTL_5M_MS
        } else {
            CACHE_TTL_1H_MS
        };
        let idle_ms = now_ms - ts_ms;
        return idle_ms <= ttl_ms - BOUNDARY_SAFETY_MARGIN_MS;
    }
    // No usage line in the window: guaranteed silent only when the entire file fit in our read.
    read_full_file
}

fn cache_cold_is_fast_silent(payload: &Value, claude_home: &Path, now_ms: i128) -> bool {
    if payload.get("hook_event_name").and_then(Value::as_str) == Some("SessionStart") {
        return false;
    }
    // Slash commands return before touching any resume marker or transcript.
    if payload
        .get("prompt")
        .and_then(Value::as_str)
        .is_some_and(|p| p.trim_start().starts_with('/'))
    {
        return true;
    }
    // If a resume marker exists for this session, cache-cold.ts deletes it (state mutation).
    if let Some(session_id) = payload.get("session_id").and_then(Value::as_str)
        && !session_id.is_empty()
    {
        let marker = claude_home
            .join("tmp")
            .join(format!("cache-cold-resume-{}.flag", sha256_hex(session_id.as_bytes())));
        match marker.try_exists() {
            Ok(false) => {}
            _ => return false,
        }
    }
    match payload.get("transcript_path").and_then(Value::as_str) {
        Some(path) if !path.is_empty() => transcript_is_warm_or_small(Path::new(path), now_ms),
        _ => true,
    }
}

fn parse_resets_at_ms(val: &Value) -> Option<f64> {
    let numeric = match val {
        Value::Number(n) if n.is_finite() => *n,
        Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                return None;
            }
            if let Ok(n) = trimmed.parse::<f64>()
                && n.is_finite()
            {
                n
            } else {
                return None;
            }
        }
        _ => return None,
    };
    Some(if numeric < 1e11 {
        numeric * 1000.0
    } else {
        numeric
    })
}

enum WindowResolution {
    None,
    Some(f64),
    Uncertain,
}

fn resolve_rate_limit_window(
    sessions: &[&Value],
    field: &str,
    now_ms: f64,
) -> WindowResolution {
    let margin = BOUNDARY_SAFETY_MARGIN_MS as f64;
    let mut live: Vec<(f64, f64)> = Vec::new();
    for &sess in sessions {
        let Some(window) = sess.get(field) else {
            continue;
        };
        if matches!(window, Value::Null) {
            return WindowResolution::Uncertain;
        }
        let Some(w_obj) = window.as_object() else {
            return WindowResolution::Uncertain;
        };
        let Some(pct_val) = w_obj.get("used_percentage") else {
            continue;
        };
        let Some(pct) = pct_val.as_f64().filter(|n| n.is_finite()) else {
            return WindowResolution::Uncertain;
        };
        let Some(resets_val) = w_obj.get("resets_at") else {
            continue;
        };
        let Some(reset_ms) = parse_resets_at_ms(resets_val) else {
            return WindowResolution::Uncertain;
        };
        if (reset_ms - now_ms).abs() <= margin {
            return WindowResolution::Uncertain;
        }
        if reset_ms <= now_ms {
            continue;
        }
        live.push((reset_ms, pct));
    }
    if live.is_empty() {
        return WindowResolution::None;
    }
    let max_reset = live
        .iter()
        .map(|&(r, _)| r)
        .fold(f64::NEG_INFINITY, f64::max);
    let max_pct = live
        .iter()
        .filter(|&&(r, _)| r == max_reset)
        .map(|&(_, p)| p)
        .fold(f64::NEG_INFINITY, f64::max);
    WindowResolution::Some(max_pct)
}

fn quota_steer_state_is_normal(claude_home: &Path) -> bool {
    let path = claude_home.join("tmp").join("quota-steer-state.json");
    match read_json_file_bounded(&path, MAX_STATE_FILE_BYTES) {
        ReadJsonFile::Parsed(val) => {
            val.get("band").and_then(Value::as_str) == Some("normal")
                && val
                    .get("lastEmit")
                    .and_then(Value::as_f64)
                    .is_some_and(f64::is_finite)
        }
        ReadJsonFile::Missing | ReadJsonFile::Unusable => false,
    }
}

fn quota_steer_is_fast_silent(claude_home: &Path, now_ms: i128) -> bool {
    let cache_path = claude_home.join("tmp").join("rate-limits.json");
    let cache = match read_json_file_bounded(&cache_path, MAX_STATE_FILE_BYTES) {
        ReadJsonFile::Missing => return true,
        ReadJsonFile::Unusable => return false,
        ReadJsonFile::Parsed(v) => v,
    };
    let Some(obj) = cache.as_object() else {
        return false;
    };
    if !obj
        .get("updated_at")
        .and_then(Value::as_f64)
        .is_some_and(f64::is_finite)
    {
        return false;
    }
    let Some(sessions_val) = obj.get("sessions") else {
        return true;
    };
    let Some(sessions_map) = sessions_val.as_object() else {
        return false;
    };

    let now_f = now_ms as f64;
    let margin = BOUNDARY_SAFETY_MARGIN_MS as f64;
    let mut not_stale: Vec<&Value> = Vec::with_capacity(sessions_map.len());
    for entry in sessions_map.values() {
        let Some(updated) = entry
            .get("updated_at")
            .and_then(Value::as_f64)
            .filter(|n| n.is_finite())
        else {
            return false;
        };
        let age = now_f - updated;
        if (age - RATE_LIMITS_STALE_MS).abs() <= margin {
            return false;
        }
        if age <= RATE_LIMITS_STALE_MS {
            not_stale.push(entry);
        }
    }
    if not_stale.is_empty() {
        return true;
    }

    let five_hour = match resolve_rate_limit_window(&not_stale, "five_hour", now_f) {
        WindowResolution::Uncertain => return false,
        WindowResolution::None => None,
        WindowResolution::Some(p) => Some(p),
    };
    let seven_day = match resolve_rate_limit_window(&not_stale, "seven_day", now_f) {
        WindowResolution::Uncertain => return false,
        WindowResolution::None => None,
        WindowResolution::Some(p) => Some(p),
    };

    if five_hour.is_none() && seven_day.is_none() {
        return true;
    }
    if five_hour.is_some_and(|p| p >= FIVE_HOUR_ELEVATED)
        || seven_day.is_some_and(|p| p >= SEVEN_DAY_ELEVATED)
    {
        return false;
    }
    // Normal band: quota-steer.ts writes quota-steer-state.json unless prev.band === "normal".
    quota_steer_state_is_normal(claude_home)
}

fn escalate_threshold_from_env() -> Option<f64> {
    match env::var("CC_ESCALATE_THRESHOLD") {
        Err(_) => Some(3.0),
        Ok(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return Some(3.0);
            }
            if is_ascii_digits(trimmed)
                && let Ok(n) = trimmed.parse::<u64>()
                && n >= 1
            {
                Some(n as f64)
            } else {
                None
            }
        }
    }
}

fn escalate_model_is_fast_silent(payload: &Value, claude_home: &Path) -> bool {
    let Some(threshold) = escalate_threshold_from_env() else {
        return false;
    };
    let session_id = payload
        .get("session_id")
        .and_then(Value::as_str)
        .filter(|s| is_safe_session_id(s))
        .unwrap_or("unknown");
    let sig_path = claude_home
        .join("tmp")
        .join(format!("problem-signatures-{session_id}"));
    let sigs = match read_json_file_bounded(&sig_path, MAX_STATE_FILE_BYTES) {
        ReadJsonFile::Missing => return true,
        ReadJsonFile::Unusable => return false,
        ReadJsonFile::Parsed(v) => v,
    };
    let Some(map) = sigs.as_object() else {
        return false;
    };
    if map.is_empty() {
        return true;
    }
    map.values().all(|entry| {
        entry
            .get("count")
            .and_then(Value::as_f64)
            .is_some_and(|c| c.is_finite() && c < threshold)
    })
}

/// True iff all three `UserPromptSubmit` handlers (`cache-cold`, `quota-steer`,
/// `escalate-model`) are guaranteed to exit 0 silently with zero state writes.
pub fn user_prompt_submit_is_fast_silent_at(
    raw_stdin: &str,
    claude_home: &Path,
    now_ms: i128,
) -> bool {
    let Ok(payload) = crate::json::parse(raw_stdin) else {
        return false;
    };
    if payload.as_object().is_none() {
        return false;
    }
    cache_cold_is_fast_silent(&payload, claude_home, now_ms)
        && quota_steer_is_fast_silent(claude_home, now_ms)
        && escalate_model_is_fast_silent(&payload, claude_home)
}

pub fn user_prompt_submit_is_fast_silent(raw_stdin: &str, claude_home: &Path) -> bool {
    let Some(now_ms) = now_unix_millis() else {
        return false;
    };
    user_prompt_submit_is_fast_silent_at(raw_stdin, claude_home, now_ms)
}

// ---------------------------------------------------------------------------
// 4. PostToolUse native fast-path (tool-cadence + post-edit + promote-memory)
// ---------------------------------------------------------------------------

fn contains_git_mutating_keyword(cmd: &str) -> bool {
    let lower = cmd.to_ascii_lowercase();
    if lower.contains("cherry-pick") {
        return true;
    }
    lower
        .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
        .any(|word| {
            matches!(
                word,
                "commit"
                    | "push"
                    | "pull"
                    | "merge"
                    | "rebase"
                    | "reset"
                    | "checkout"
                    | "switch"
                    | "am"
                    | "revert"
            )
        })
}

/// Read-only Bash commands for `PostToolUse`: guaranteed silent no-op for `tool-cadence`
/// (which is the only `PostToolUse` handler matching `Bash`).
pub fn is_fast_safe_post_bash(cmd: &str) -> bool {
    if cmd.trim().is_empty() {
        return true;
    }
    if contains_git_mutating_keyword(cmd) {
        return false;
    }
    let Some(stages) = parse_safe_compound_stages(cmd) else {
        return false;
    };
    stages.iter().all(|stage| {
        let argv: Vec<&str> = stage.tokens.iter().map(|t| t.text.as_str()).collect();
        if stage.piped_in {
            is_fast_safe_pipe_sink_argv(&argv)
        } else {
            is_fast_safe_bash_argv(&argv)
        }
    })
}

/// Conservative mirror of `isAutoMemoryPath` in `src/hooks/promote-memory.ts`.
pub fn is_auto_memory_path(file_path: &str) -> bool {
    let posix = file_path.replace('\\', "/");
    posix.contains("/.claude/projects/") && posix.contains("/memory/")
}

/// Explicit allowlist of extensions that `src/scripts/post-edit.ts` never formats,
/// never checks for `console.log`, never lints (Swift/Python), and never emits a
/// component review banner for.
pub fn is_fast_safe_post_edit_ext(file_path: &str) -> bool {
    if file_path.ends_with('/') || file_path.ends_with('\\') {
        return false;
    }
    let base = file_path.rsplit(['/', '\\']).next().unwrap_or(file_path);
    let Some(dot) = base.rfind('.') else {
        return false;
    };
    if dot == 0 {
        return false;
    }
    let ext = base[dot..].to_ascii_lowercase();
    matches!(
        ext.as_str(),
        ".md"
            | ".txt"
            | ".toml"
            | ".rs"
            | ".sh"
            | ".bash"
            | ".zsh"
            | ".yml"
            | ".yaml"
            | ".lock"
            | ".sql"
            | ".go"
            | ".c"
            | ".h"
            | ".cc"
            | ".cpp"
            | ".hpp"
            | ".rb"
            | ".java"
            | ".kt"
            | ".zig"
            | ".proto"
            | ".graphql"
            | ".csv"
            | ".svg"
            | ".xml"
            | ".html"
            | ".ini"
            | ".cfg"
            | ".conf"
            | ".log"
            | ".jsonl"
    )
}

fn sentinel_selects_daemon_engine(claude_dir: &Path) -> bool {
    let path = claude_dir.join(".cc-settings-version");
    let (file, meta) = match open_regular_file(&path) {
        RegularFileOpen::Opened(f, m) => (f, m),
        // readSentinel() catches ENOENT/EACCES/EPERM and falls back to native-ts (no daemon).
        RegularFileOpen::NotFound | RegularFileOpen::PermissionDenied => return false,
        RegularFileOpen::Other => return true,
    };
    if meta.len() > MAX_SENTINEL_BYTES {
        return true;
    }
    let mut buf = Vec::with_capacity((meta.len() as usize).min(MAX_SENTINEL_BYTES as usize));
    if file
        .take(MAX_SENTINEL_BYTES + 1)
        .read_to_end(&mut buf)
        .is_err()
    {
        return true;
    }
    let Ok(text) = std::str::from_utf8(&buf) else {
        return true;
    };
    if !text.contains("llm-tldr") {
        return false;
    }
    let Ok(val) = crate::json::parse(text) else {
        return true;
    };
    val.get("engine").and_then(Value::as_str) == Some("llm-tldr")
        && val.get("engine_explicit").and_then(Value::as_bool) == Some(true)
}

fn home_claude_dir() -> PathBuf {
    let home = env::var("HOME")
        .or_else(|_| env::var("USERPROFILE"))
        .unwrap_or_else(|_| ".".to_string());
    PathBuf::from(home).join(".claude")
}

/// True iff `resolveEngine()` in `src/lib/code-intel-engine.ts` resolves to an
/// engine with `supportsDaemon === false` (so step 3 of `post-edit.ts` is a no-op).
fn code_intel_has_no_daemon(claude_home: &Path) -> bool {
    if let Ok(env_id) = env::var("CC_CODE_INTEL_ENGINE")
        && !env_id.is_empty()
    {
        return env_id != "llm-tldr";
    }
    let default_claude = home_claude_dir();
    if sentinel_selects_daemon_engine(&default_claude) {
        return false;
    }
    if claude_home != default_claude && sentinel_selects_daemon_engine(claude_home) {
        return false;
    }
    true
}

/// True iff every `PostToolUse` handler matching `tool_name` is guaranteed to exit
/// 0 silently with zero side effects and zero state writes.
pub fn post_tool_use_is_fast_silent(raw_stdin: &str, claude_home: &Path) -> bool {
    let Ok(payload) = crate::json::parse(raw_stdin) else {
        return false;
    };
    if payload.as_object().is_none() {
        return false;
    }
    let Some(tool_name) = payload.get("tool_name").and_then(Value::as_str) else {
        return false;
    };
    let tool_input = payload.get("tool_input");
    match tool_name {
        "Bash" => {
            let cmd = tool_input
                .and_then(|v| v.get("command"))
                .and_then(Value::as_str)
                .unwrap_or("");
            is_fast_safe_post_bash(cmd)
        }
        "Edit" | "Write" => {
            let file_path = tool_input
                .and_then(|v| v.get("file_path"))
                .and_then(Value::as_str)
                .unwrap_or("");
            if file_path.is_empty() {
                return true;
            }
            !is_auto_memory_path(file_path)
                && is_fast_safe_post_edit_ext(file_path)
                && code_intel_has_no_daemon(claude_home)
        }
        _ => false,
    }
}

// ---------------------------------------------------------------------------
// 5. Stop native fast-path (ask-gate + stop-gate)
// ---------------------------------------------------------------------------

/// Pure Stop fast-path check parameterized by env flags (for deterministic tests).
pub fn stop_is_fast_silent_with_env(
    raw_stdin: &str,
    stop_gate_env: Option<&str>,
    stop_gate_cmd_env: Option<&str>,
) -> bool {
    if stop_gate_env.is_some_and(|v| !v.trim().is_empty()) {
        return false;
    }
    if stop_gate_cmd_env.is_some_and(|v| !v.trim().is_empty()) {
        return false;
    }
    let Ok(payload) = crate::json::parse(raw_stdin) else {
        return false;
    };
    if payload.as_object().is_none() {
        return false;
    }
    if payload.get("stop_hook_active").and_then(Value::as_bool) == Some(true) {
        return false;
    }
    let Some(msg) = payload
        .get("last_assistant_message")
        .and_then(Value::as_str)
    else {
        return false;
    };
    !msg.is_empty() && !msg.contains('?')
}

/// True iff both `ask-gate.ts` and `stop-gate.ts` are guaranteed to exit 0
/// silently with zero stdout, zero stderr, and zero subprocesses.
pub fn stop_is_fast_silent(raw_stdin: &str) -> bool {
    let gate = env::var("ENGINE_STOP_GATE").ok();
    let gate_cmd = env::var("ENGINE_STOP_GATE_CMD").ok();
    stop_is_fast_silent_with_env(raw_stdin, gate.as_deref(), gate_cmd.as_deref())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process;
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
            let dir = base.join(format!("engine-core-fp-{label}-{pid}-{nanos}-{seq}"));
            match fs::create_dir(&dir) {
                Ok(()) => return dir,
                Err(err) if err.kind() == ErrorKind::AlreadyExists => continue,
                Err(err) => panic!("create temp dir {}: {err}", dir.display()),
            }
        }
        panic!("failed to allocate unique temp dir for {label}");
    }

    #[test]
    fn sha256_matches_standard_vectors() {
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn compound_bash_accepts_safe_chains_quotes_and_pipe_sinks() {
        for cmd in [
            "",
            "   ",
            "git status -sb",
            "git status -sb && git diff --stat",
            "git status -sb || git rev-parse --short HEAD",
            "git status -sb; git diff --stat",
            "git log --oneline -n 5 | head -n 5",
            "git log --oneline -n 20 | tail -n 10",
            "git log --oneline -n 20 | tail -n +2 | head -5",
            "git status --porcelain | wc -l",
            "git ls-files | sort -u | head -n 10",
            "git log --format=\"%h %s\" -n 5 | head -n 5",
            "git log --pretty=format:'%h %an' -n 10 | sort | uniq -c | sort -rn | head -n 5",
            "git status -sb | cut -d ' ' -f 2 | sort -u",
            "git diff --stat \"src/lib/foo.ts\" && bun run typecheck",
            "cargo check --all-targets && cargo test --release",
            "bun test \"tests/foo.test.ts\" && bun run lint",
            "git branch --show-current",
        ] {
            assert!(is_fast_safe_compound_bash(cmd), "expected safe: {cmd}");
        }
    }

    #[test]
    fn compound_bash_rejects_unsafe_commands_redirects_expansions_and_file_sinks() {
        for cmd in [
            "git status && rm -rf /",
            "git status && rm tests/a.test.ts",
            "git log | cat .env",
            "git log | head -n 5 .env",
            "git log | head -n 5 README.md",
            "git log | tail -f",
            "git log | sort -o /tmp/out.txt",
            "git log | sort --output=/tmp/out.txt",
            "git log | uniq /tmp/out.txt",
            "git log | cut -d: -f1 /etc/passwd",
            "git log | wc -l /etc/passwd",
            "head .env",
            "head -n 5 README.md",
            "git status && head -n 5",
            "git diff .env",
            "git status && echo $SECRET",
            "git status && `whoami`",
            "git status > /tmp/out",
            "git status < /dev/null",
            "git status && (rm -rf /)",
            "git status && { rm -rf /; }",
            "git status\nrm -rf /",
            "git status & git diff",
            "git status &&",
            "&& git status",
            "git status \"unclosed",
            "\"git\" status",
            "git -c core.pager=evil status",
            "git diff --no-index /dev/null /etc/passwd",
            "git diff --ext-diff",
            "git log --grep=\"rm -rf /\"",
            "git log --grep=\"git push --force\"",
            "git log --grep=\"a;b\"",
            "git status *.ts",
            "git status ~",
            "git status # comment",
            "git status !",
            "git status \\",
            "bun run deploy",
            "cargo test --config=evil.toml",
        ] {
            assert!(!is_fast_safe_compound_bash(cmd), "expected unsafe: {cmd}");
        }
    }

    #[test]
    fn user_prompt_submit_fast_path_checks_cache_quota_and_escalate() {
        let dir = make_temp_dir("ups");
        let tmp = dir.join("tmp");
        fs::create_dir_all(&tmp).unwrap();
        let now_ms = parse_iso8601_millis("2026-12-26T14:00:00.000Z").unwrap();

        // Warm transcript (2 min ago, 1h TTL) + missing rate-limits + missing signatures -> fast!
        let transcript = dir.join("session.jsonl");
        fs::write(
            &transcript,
            r#"{"type":"assistant","timestamp":"2026-12-26T13:58:00.000Z","message":{"model":"claude-sonnet-4-6","usage":{"input_tokens":1000,"cache_read_input_tokens":150000,"cache_creation_input_tokens":0}}}"#,
        )
        .unwrap();
        let payload = format!(
            r#"{{"session_id":"sess-1","prompt":"check tests","transcript_path":"{}"}}"#,
            transcript.display().to_string().replace('\\', "\\\\")
        );
        assert!(user_prompt_submit_is_fast_silent_at(&payload, &dir, now_ms));

        // Cold transcript (2h ago, 150k tokens) -> delegate!
        let cold_transcript = dir.join("cold.jsonl");
        fs::write(
            &cold_transcript,
            r#"{"type":"assistant","timestamp":"2026-12-26T11:00:00.000Z","message":{"model":"claude-sonnet-4-6","usage":{"input_tokens":1000,"cache_read_input_tokens":150000,"cache_creation_input_tokens":0}}}"#,
        )
        .unwrap();
        let cold_payload = format!(
            r#"{{"session_id":"sess-1","prompt":"check tests","transcript_path":"{}"}}"#,
            cold_transcript.display().to_string().replace('\\', "\\\\")
        );
        assert!(!user_prompt_submit_is_fast_silent_at(
            &cold_payload,
            &dir,
            now_ms
        ));

        // Slash command on cold transcript -> fast!
        let slash_payload = format!(
            r#"{{"session_id":"sess-1","prompt":"/clear","transcript_path":"{}"}}"#,
            cold_transcript.display().to_string().replace('\\', "\\\\")
        );
        assert!(user_prompt_submit_is_fast_silent_at(
            &slash_payload,
            &dir,
            now_ms
        ));

        // Normal rate-limits WITHOUT quota-steer-state.json -> delegate (so Bun writes state)!
        let reset_s = ((now_ms / 1000) + 3600) as i64;
        fs::write(
            tmp.join("rate-limits.json"),
            format!(
                r#"{{"updated_at":{now_ms},"sessions":{{"s1":{{"updated_at":{now_ms},"five_hour":{{"used_percentage":25,"resets_at":"{reset_s}"}}}}}}}}"#
            ),
        )
        .unwrap();
        assert!(!user_prompt_submit_is_fast_silent_at(&payload, &dir, now_ms));

        // With quota-steer-state.json already at band="normal" -> fast!
        fs::write(
            tmp.join("quota-steer-state.json"),
            r#"{"band":"normal","lastEmit":0}"#,
        )
        .unwrap();
        assert!(user_prompt_submit_is_fast_silent_at(&payload, &dir, now_ms));

        // Elevated quota (70% >= 60%) -> delegate!
        fs::write(
            tmp.join("rate-limits.json"),
            format!(
                r#"{{"updated_at":{now_ms},"sessions":{{"s1":{{"updated_at":{now_ms},"five_hour":{{"used_percentage":70,"resets_at":"{reset_s}"}}}}}}}}"#
            ),
        )
        .unwrap();
        assert!(!user_prompt_submit_is_fast_silent_at(&payload, &dir, now_ms));

        // Reset rate-limits to normal, add problem-signatures below threshold (count=2 < 3) -> fast!
        fs::write(
            tmp.join("rate-limits.json"),
            format!(
                r#"{{"updated_at":{now_ms},"sessions":{{"s1":{{"updated_at":{now_ms},"five_hour":{{"used_percentage":25,"resets_at":"{reset_s}"}}}}}}}}"#
            ),
        )
        .unwrap();
        fs::write(
            tmp.join("problem-signatures-sess-1"),
            r#"{"Bash:err":{"tool":"Bash","count":2,"sample":"boom"}}"#,
        )
        .unwrap();
        assert!(user_prompt_submit_is_fast_silent_at(&payload, &dir, now_ms));

        // Problem-signatures at threshold (count=3 >= 3) -> delegate!
        fs::write(
            tmp.join("problem-signatures-sess-1"),
            r#"{"Bash:err":{"tool":"Bash","count":3,"sample":"boom"}}"#,
        )
        .unwrap();
        assert!(!user_prompt_submit_is_fast_silent_at(&payload, &dir, now_ms));

        // Remove signatures, add resume marker for sess-1 -> delegate (cache-cold deletes it)!
        let _ = fs::remove_file(tmp.join("problem-signatures-sess-1"));
        fs::write(
            tmp.join(format!(
                "cache-cold-resume-{}.flag",
                sha256_hex(b"sess-1")
            )),
            r#"{"kind":"warned","gap":"abc"}"#,
        )
        .unwrap();
        assert!(!user_prompt_submit_is_fast_silent_at(&payload, &dir, now_ms));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn post_tool_use_fast_path_distinguishes_safe_vs_mutating_and_formattable() {
        let dir = make_temp_dir("post");

        // Safe read-only Bash git queries -> fast!
        for cmd in [
            "git status -sb",
            "git status -sb && git diff --stat",
            "git log --oneline -n 5 | head -n 5",
            "git rev-parse HEAD",
            "git branch --show-current",
        ] {
            let raw = format!(
                r#"{{"tool_name":"Bash","tool_input":{{"command":"{cmd}"}}}}"#
            );
            assert!(post_tool_use_is_fast_silent(&raw, &dir), "expected fast: {cmd}");
        }

        // Mutating git commands -> delegate!
        for cmd in [
            "git commit -m fix",
            "git push origin main",
            "git checkout main",
            "git switch -c feat",
            "git pull --ff-only",
            "git rebase main",
            "git merge main",
            "git reset --soft HEAD~1",
            "git cherry-pick abc123",
            "git revert abc123",
            "git log --grep=commit",
        ] {
            let raw = format!(
                r#"{{"tool_name":"Bash","tool_input":{{"command":"{cmd}"}}}}"#
            );
            assert!(
                !post_tool_use_is_fast_silent(&raw, &dir),
                "expected delegate: {cmd}"
            );
        }

        // Safe non-formattable Edit/Write -> fast!
        for path in ["README.md", "Cargo.toml", "crates/engine-core/src/main.rs", "notes.txt", "ci.yml"] {
            let raw = format!(
                r#"{{"tool_name":"Edit","tool_input":{{"file_path":"{path}"}}}}"#
            );
            assert!(
                post_tool_use_is_fast_silent(&raw, &dir),
                "expected fast: {path}"
            );
        }

        // Formattable / linted / component / memory paths -> delegate!
        for path in [
            "src/foo.ts",
            "src/App.tsx",
            "src/util.js",
            "src/Card.jsx",
            "package.json",
            "styles.css",
            "app/View.swift",
            "scripts/check.py",
            "/Users/me/.claude/projects/proj/memory/feedback_foo.md",
        ] {
            let raw = format!(
                r#"{{"tool_name":"Write","tool_input":{{"file_path":"{path}"}}}}"#
            );
            assert!(
                !post_tool_use_is_fast_silent(&raw, &dir),
                "expected delegate: {path}"
            );
        }

        // Agent / Task / EnterWorktree -> delegate!
        assert!(!post_tool_use_is_fast_silent(
            r#"{"tool_name":"Agent","tool_input":{"subagent_type":"implementer"}}"#,
            &dir
        ));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn stop_fast_path_checks_env_active_flag_and_question_mark() {
        // Non-question message, no env gate, stop_hook_active false/absent -> fast!
        assert!(stop_is_fast_silent_with_env(
            r#"{"stop_hook_active":false,"last_assistant_message":"Done. All tests pass."}"#,
            None,
            None
        ));
        assert!(stop_is_fast_silent_with_env(
            r#"{"last_assistant_message":"Done. All tests pass."}"#,
            Some(""),
            Some("   ")
        ));

        // Question mark in message -> delegate!
        assert!(!stop_is_fast_silent_with_env(
            r#"{"stop_hook_active":false,"last_assistant_message":"Should I push?"}"#,
            None,
            None
        ));

        // Empty or missing message -> delegate!
        assert!(!stop_is_fast_silent_with_env(
            r#"{"stop_hook_active":false,"last_assistant_message":""}"#,
            None,
            None
        ));
        assert!(!stop_is_fast_silent_with_env(
            r#"{"stop_hook_active":false}"#,
            None,
            None
        ));

        // stop_hook_active true -> delegate!
        assert!(!stop_is_fast_silent_with_env(
            r#"{"stop_hook_active":true,"last_assistant_message":"Done."}"#,
            None,
            None
        ));

        // ENGINE_STOP_GATE or ENGINE_STOP_GATE_CMD set -> delegate!
        assert!(!stop_is_fast_silent_with_env(
            r#"{"stop_hook_active":false,"last_assistant_message":"Done."}"#,
            Some("1"),
            None
        ));
        assert!(!stop_is_fast_silent_with_env(
            r#"{"stop_hook_active":false,"last_assistant_message":"Done."}"#,
            None,
            Some("bun test")
        ));
    }
}
