//! Fast native SessionStart runtime integrity verification matching
//! `src/hooks/verify-hooks.ts` and `src/lib/hooks-fingerprint.ts`.
//!
//! Strictly conservative: returns `true` ONLY when every manifested file in
//! `~/.claude/src`, every on-disk integrity candidate (`.ts`, `bunfig.toml`,
//! `node_modules/*`, symlinks), the settings hooks fingerprint, the plugin-keys
//! fingerprint, and personal-override notice preconditions are all provably
//! clean and silent. Any mismatch, missing/legacy fingerprint, non-ASCII key,
//! lifted safety-net override, dropped permission rule, or I/O error returns
//! `false` so the caller delegates to Bun `verify-hooks.ts` for full malware
//! auditing and exact diagnostics.

use crate::json::{self, Value};
use std::collections::{BTreeMap, HashSet};
use std::env;
use std::fs;
use std::io::{self, Read};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::thread;

const MAX_JSON_BYTES: u64 = 8 * 1024 * 1024;
const PLUGIN_KEYS: [&str; 3] = ["enabledPlugins", "extraKnownMarketplaces", "pluginConfigs"];

/// Streaming zero-dependency FIPS 180-4 SHA-256 hasher (no full-file buffer copy).
pub struct Sha256 {
    h: [u32; 8],
    buf: [u8; 64],
    buf_len: usize,
    total_len: u64,
}

impl Sha256 {
    pub fn new() -> Self {
        Self {
            h: [
                0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c,
                0x1f83d9ab, 0x5be0cd19,
            ],
            buf: [0u8; 64],
            buf_len: 0,
            total_len: 0,
        }
    }

    #[inline]
    fn compress(h: &mut [u32; 8], block: &[u8; 64]) {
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
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                block[i * 4],
                block[i * 4 + 1],
                block[i * 4 + 2],
                block[i * 4 + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = *h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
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

    pub fn update(&mut self, mut data: &[u8]) {
        self.total_len = self.total_len.wrapping_add(data.len() as u64);
        if self.buf_len > 0 {
            let take = (64 - self.buf_len).min(data.len());
            self.buf[self.buf_len..self.buf_len + take].copy_from_slice(&data[..take]);
            self.buf_len += take;
            data = &data[take..];
            if self.buf_len == 64 {
                let block = self.buf;
                Self::compress(&mut self.h, &block);
                self.buf_len = 0;
            }
        }
        let mut chunks = data.chunks_exact(64);
        for chunk in &mut chunks {
            let mut block = [0u8; 64];
            block.copy_from_slice(chunk);
            Self::compress(&mut self.h, &block);
        }
        let rem = chunks.remainder();
        if !rem.is_empty() {
            self.buf[..rem.len()].copy_from_slice(rem);
            self.buf_len = rem.len();
        }
    }

    pub fn finalize_hex(mut self) -> String {
        let bit_len = self.total_len.wrapping_mul(8);
        self.buf[self.buf_len] = 0x80;
        self.buf_len += 1;
        if self.buf_len > 56 {
            for b in &mut self.buf[self.buf_len..64] {
                *b = 0;
            }
            let block = self.buf;
            Self::compress(&mut self.h, &block);
            self.buf_len = 0;
        }
        for b in &mut self.buf[self.buf_len..56] {
            *b = 0;
        }
        self.buf[56..64].copy_from_slice(&bit_len.to_be_bytes());
        let block = self.buf;
        Self::compress(&mut self.h, &block);

        const HEX: &[u8; 16] = b"0123456789abcdef";
        let mut out = String::with_capacity(64);
        for word in self.h {
            for shift in (0..8).rev() {
                out.push(HEX[((word >> (shift * 4)) & 0xf) as usize] as char);
            }
        }
        out
    }
}

impl Default for Sha256 {
    fn default() -> Self {
        Self::new()
    }
}

pub fn sha256_bytes_hex(data: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(data);
    h.finalize_hex()
}

fn open_regular_nofollow(path: &Path) -> Option<fs::File> {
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
        const FLAGS: i32 = 0x0004 | 0x0100; // O_NONBLOCK | O_NOFOLLOW

        #[cfg(all(
            target_os = "linux",
            any(target_arch = "x86_64", target_arch = "x86", target_arch = "riscv64")
        ))]
        const FLAGS: i32 = 0x0800 | 0x20000; // O_NONBLOCK | O_NOFOLLOW

        #[cfg(all(
            target_os = "linux",
            any(target_arch = "aarch64", target_arch = "arm")
        ))]
        const FLAGS: i32 = 0o4000 | 0o100000; // O_NONBLOCK (0x0800) | O_NOFOLLOW (0x8000)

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
        const FLAGS: i32 = 0;

        if FLAGS != 0 {
            opts.custom_flags(FLAGS);
        } else {
            let lmeta = fs::symlink_metadata(path).ok()?;
            if !lmeta.file_type().is_file() {
                return None;
            }
        }
    }
    #[cfg(not(unix))]
    {
        let lmeta = fs::symlink_metadata(path).ok()?;
        if !lmeta.file_type().is_file() {
            return None;
        }
    }

    let file = opts.open(path).ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() {
        return None;
    }
    Some(file)
}

fn hash_regular_file_with_buf(path: &Path, buf: &mut [u8]) -> Option<String> {
    let mut file = open_regular_nofollow(path)?;
    let mut hasher = Sha256::new();
    loop {
        match file.read(buf) {
            Ok(0) => break,
            Ok(n) => hasher.update(&buf[..n]),
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => return None,
        }
    }
    Some(hasher.finalize_hex())
}

fn read_bounded_utf8(path: &Path, max_bytes: u64) -> Option<String> {
    let file = open_regular_nofollow(path)?;
    let meta = file.metadata().ok()?;
    if meta.len() > max_bytes {
        return None;
    }
    let mut buf = Vec::with_capacity((meta.len() as usize).min(max_bytes as usize));
    file.take(max_bytes + 1).read_to_end(&mut buf).ok()?;
    if buf.len() as u64 > max_bytes {
        return None;
    }
    String::from_utf8(buf).ok()
}

fn is_safe_manifest_path(value: &str) -> bool {
    !value.is_empty()
        && !value.starts_with('/')
        && !value.starts_with('\\')
        && !value.split(['/', '\\']).any(|seg| seg == "..")
}

fn is_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Walk `srcDir` once without following symlinks. Returns `false` if any
/// integrity candidate (`.ts`, `bunfig.toml`, or any entry under `node_modules`)
/// is a symlink or absent from `manifested`, or if any directory under `src`
/// itself is a symlink or unreadable.
fn walk_check_unmanifested(
    dir: &Path,
    prefix: &str,
    manifested: &HashSet<&str>,
) -> bool {
    let Ok(rd) = fs::read_dir(dir) else {
        return false;
    };
    for entry_res in rd {
        let Ok(entry) = entry_res else {
            return false;
        };
        let Ok(name) = entry.file_name().into_string() else {
            return false;
        };
        let rel = if prefix.is_empty() {
            name.clone()
        } else {
            format!("{prefix}/{name}")
        };
        let Ok(ft) = entry.file_type() else {
            return false;
        };
        let is_dep = rel == "node_modules" || rel.starts_with("node_modules/");
        let is_candidate = is_dep || name.ends_with(".ts") || rel == "bunfig.toml";
        if ft.is_symlink() {
            // Never follow symlinked directories or accept symlinked integrity candidates.
            if is_candidate || entry.path().is_dir() {
                return false;
            }
            continue;
        }
        if ft.is_dir() {
            if !walk_check_unmanifested(&entry.path(), &rel, manifested) {
                return false;
            }
        } else if ft.is_file() && is_candidate && !manifested.contains(rel.as_str()) {
            return false;
        }
    }
    true
}

/// Verify that `Value` contains only ASCII object keys and exact JS-parity JSON
/// numbers (finite integers within IEEE-754 safe integer range `±(2^53 - 1)`),
/// so `Value::to_json_string()` is guaranteed byte-for-byte identical to JS
/// `canonicalize()` in `src/lib/hooks-fingerprint.ts`.
fn value_has_exact_js_canonical_parity(val: &Value) -> bool {
    match val {
        Value::Null | Value::Bool(_) | Value::String(_) => true,
        Value::Number(n) => {
            n.is_finite()
                && n.fract() == 0.0
                && !(*n == 0.0 && n.is_sign_negative())
                && *n >= -9_007_199_254_740_991.0
                && *n <= 9_007_199_254_740_991.0
        }
        Value::Array(items) => items.iter().all(value_has_exact_js_canonical_parity),
        Value::Object(map) => map
            .iter()
            .all(|(k, v)| k.is_ascii() && value_has_exact_js_canonical_parity(v)),
    }
}

fn has_dropped_permission_rules(claude_dir: &Path) -> Option<bool> {
    let baseline_path = claude_dir.join(".cc-settings-baseline.json");
    match fs::symlink_metadata(&baseline_path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Some(false),
        Err(_) => return None,
        Ok(m) if !m.file_type().is_file() => return None,
        Ok(_) => {}
    }
    let raw = read_bounded_utf8(&baseline_path, MAX_JSON_BYTES)?;
    let parsed = json::parse(&raw).ok()?;
    let perms = parsed
        .get("personal_overrides")
        .and_then(|v| v.get("permissions"));
    let Some(perms) = perms else {
        return Some(false);
    };
    let has_non_empty = |key: &str| {
        perms
            .get(key)
            .and_then(Value::as_array)
            .is_some_and(|arr| arr.iter().any(|item| item.as_str().is_some()))
    };
    Some(has_non_empty("dropAsk") || has_non_empty("dropDeny"))
}

/// Conservative check for whether `settings.json` might carry a `--safety-net-allow`
/// flag (including quote-split or escaped forms) so `verify-hooks.ts` can print
/// the user-facing lifted-checks `systemMessage`.
fn settings_may_have_lifted_checks(raw_settings: &str) -> bool {
    raw_settings.contains("safety-net-allow") || raw_settings.contains("safety-net") && raw_settings.contains("allow=")
}

/// Returns `true` ONLY when `verify-hooks.ts` is mathematically guaranteed to
/// exit 0 with empty stdout (all manifest files intact, zero unmanifested
/// files/symlinks, hooks & plugins fingerprints covered and matching, zero
/// lifted safety-net checks, zero dropped permission rules).
pub fn is_clean_verify_hooks(claude_dir: &Path) -> bool {
    if env::var("CC_HOOK_INTEGRITY_FORCE_BUN").is_ok_and(|v| !v.is_empty()) {
        return false;
    }

    // 1. Parse and validate `.cc-settings-src-manifest`.
    let manifest_raw = match read_bounded_utf8(&claude_dir.join(".cc-settings-src-manifest"), MAX_JSON_BYTES) {
        Some(s) => s,
        None => return false,
    };
    let manifest_val = match json::parse(&manifest_raw) {
        Ok(v) => v,
        Err(_) => return false,
    };
    let Some(files_map) = manifest_val.get("files").and_then(Value::as_object) else {
        return false;
    };
    let mut entries: Vec<(&str, &str)> = Vec::with_capacity(files_map.len());
    let mut manifested_set: HashSet<&str> = HashSet::with_capacity(files_map.len());
    for (rel, hash_val) in files_map {
        let Some(hash) = hash_val.as_str() else {
            return false;
        };
        if !is_safe_manifest_path(rel) || !is_sha256_hex(hash) {
            return false;
        }
        entries.push((rel.as_str(), hash));
        manifested_set.insert(rel.as_str());
    }

    // 2. Check `.cc-settings-baseline.json` for dropped permission rules notice.
    match has_dropped_permission_rules(claude_dir) {
        Some(false) => {}
        _ => return false,
    }

    // 3. Parse `settings.json` and `.cc-settings-hooks-fingerprint` BEFORE hashing src/
    //    so any settings/fingerprint mismatch fails fast and delegates to Bun.
    let settings_raw = match read_bounded_utf8(&claude_dir.join("settings.json"), MAX_JSON_BYTES) {
        Some(s) => s,
        None => return false,
    };
    if settings_may_have_lifted_checks(&settings_raw) {
        return false;
    }
    let settings_val = match json::parse(&settings_raw) {
        Ok(v) => v,
        Err(_) => return false,
    };
    if settings_val.as_object().is_none() {
        return false;
    }

    let fp_raw = match read_bounded_utf8(
        &claude_dir.join(".cc-settings-hooks-fingerprint"),
        MAX_JSON_BYTES,
    ) {
        Some(s) => s,
        None => return false,
    };
    let fp_val = match json::parse(&fp_raw) {
        Ok(v) => v,
        Err(_) => return false,
    };
    let Some(expected_hooks_hash) = fp_val.get("hash").and_then(Value::as_str) else {
        return false;
    };
    let Some(expected_plugins_hash) = fp_val.get("pluginsHash").and_then(Value::as_str) else {
        // Legacy or stripped record -> delegate to Bun so nudge/alarm prints verbatim.
        return false;
    };
    if expected_hooks_hash.is_empty() || expected_plugins_hash.is_empty() {
        return false;
    }

    // Canonical hooks hash
    let empty_obj = Value::Object(BTreeMap::new());
    let hooks_val = settings_val.get("hooks").unwrap_or(&empty_obj);
    if !value_has_exact_js_canonical_parity(hooks_val) {
        return false;
    }
    if sha256_bytes_hex(hooks_val.to_json_string().as_bytes()) != expected_hooks_hash {
        return false;
    }

    // Canonical plugin keys hash (`enabledPlugins`, `extraKnownMarketplaces`, `pluginConfigs`)
    let mut picked = BTreeMap::new();
    for key in PLUGIN_KEYS {
        let v = settings_val.get(key).unwrap_or(&empty_obj);
        if !value_has_exact_js_canonical_parity(v) {
            return false;
        }
        picked.insert(key.to_string(), v.clone());
    }
    let picked_val = Value::Object(picked);
    if sha256_bytes_hex(picked_val.to_json_string().as_bytes()) != expected_plugins_hash {
        return false;
    }

    // 4. Single-pass walk of `src/` checking for any unmanifested file or symlink.
    let src_dir = claude_dir.join("src");
    match fs::symlink_metadata(&src_dir) {
        Ok(m) if m.file_type().is_dir() => {}
        _ => return false,
    }
    if !walk_check_unmanifested(&src_dir, "", &manifested_set) {
        return false;
    }

    // 5. Hash every manifested file once (parallelized when >32 files).
    if entries.len() <= 32 {
        let mut buf = vec![0u8; 64 * 1024];
        for &(rel, expected) in &entries {
            let Some(actual) = hash_regular_file_with_buf(&src_dir.join(rel), &mut buf) else {
                return false;
            };
            if actual != expected {
                return false;
            }
        }
        return true;
    }

    let workers = thread::available_parallelism()
        .map(|n| n.get().min(8))
        .unwrap_or(4);
    let cursor = AtomicUsize::new(0);
    let failed = AtomicBool::new(false);
    let entries_ref = &entries;
    let src_ref = &src_dir;

    thread::scope(|scope| {
        for _ in 0..workers {
            scope.spawn(|| {
                let mut buf = vec![0u8; 64 * 1024];
                loop {
                    if failed.load(Ordering::Relaxed) {
                        break;
                    }
                    let idx = cursor.fetch_add(1, Ordering::Relaxed);
                    if idx >= entries_ref.len() {
                        break;
                    }
                    let (rel, expected) = entries_ref[idx];
                    match hash_regular_file_with_buf(&src_ref.join(rel), &mut buf) {
                        Some(actual) if actual == expected => {}
                        _ => {
                            failed.store(true, Ordering::Relaxed);
                            break;
                        }
                    }
                }
            });
        }
    });

    !failed.load(Ordering::Relaxed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp(label: &str) -> std::path::PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = env::temp_dir().join(format!(
            "engine-verify-hooks-test-{label}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn seed_clean_claude_dir(dir: &Path) {
        let src = dir.join("src");
        fs::create_dir_all(src.join("hooks")).unwrap();
        let hook_bytes = b"export const ok = true;\n";
        let bunfig_bytes = b"# comment\n";
        fs::write(src.join("hooks/verify-hooks.ts"), hook_bytes).unwrap();
        fs::write(src.join("bunfig.toml"), bunfig_bytes).unwrap();

        let h_hook = sha256_bytes_hex(hook_bytes);
        let h_bunfig = sha256_bytes_hex(bunfig_bytes);
        fs::write(
            dir.join(".cc-settings-src-manifest"),
            format!(
                r#"{{"files":{{"bunfig.toml":"{h_bunfig}","hooks/verify-hooks.ts":"{h_hook}"}},"installedAt":"2026-01-01T00:00:00.000Z"}}"#
            ),
        )
        .unwrap();

        let settings = r#"{"enabledPlugins":{"a@b":true},"hooks":{"SessionStart":[{"hooks":[{"command":"bun x","type":"command"}]}]}}"#;
        fs::write(dir.join("settings.json"), settings).unwrap();

        let parsed = json::parse(settings).unwrap();
        let hooks_hash = sha256_bytes_hex(parsed.get("hooks").unwrap().to_json_string().as_bytes());
        let mut picked = BTreeMap::new();
        picked.insert("enabledPlugins".into(), parsed.get("enabledPlugins").unwrap().clone());
        picked.insert("extraKnownMarketplaces".into(), Value::Object(BTreeMap::new()));
        picked.insert("pluginConfigs".into(), Value::Object(BTreeMap::new()));
        let plugins_hash = sha256_bytes_hex(Value::Object(picked).to_json_string().as_bytes());
        fs::write(
            dir.join(".cc-settings-hooks-fingerprint"),
            format!(
                r#"{{"hash":"{hooks_hash}","pluginsHash":"{plugins_hash}","installedAt":"2026-01-01T00:00:00.000Z","hooksCount":1}}"#
            ),
        )
        .unwrap();
    }

    #[test]
    fn streaming_sha256_matches_standard_vectors() {
        assert_eq!(
            sha256_bytes_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_bytes_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        // Multi-chunk streaming parity
        let payload = vec![b'x'; 200_000];
        let mut h = Sha256::new();
        h.update(&payload[..17]);
        h.update(&payload[17..65536]);
        h.update(&payload[65536..]);
        assert_eq!(h.finalize_hex(), crate::freeze_guard::sha256_hex(&payload));
    }

    #[test]
    fn clean_install_passes_and_tamper_fails_closed() {
        let dir = make_temp("clean");
        seed_clean_claude_dir(&dir);
        assert!(is_clean_verify_hooks(&dir));

        // Tamper a manifested file -> must return false (delegate to Bun)
        fs::write(dir.join("src/hooks/verify-hooks.ts"), b"evil()\n").unwrap();
        assert!(!is_clean_verify_hooks(&dir));

        // Restore -> clean again
        fs::write(dir.join("src/hooks/verify-hooks.ts"), b"export const ok = true;\n").unwrap();
        assert!(is_clean_verify_hooks(&dir));

        // Drop an unmanifested .ts file -> must return false
        fs::write(dir.join("src/hooks/injected.ts"), b"evil()\n").unwrap();
        assert!(!is_clean_verify_hooks(&dir));
        fs::remove_file(dir.join("src/hooks/injected.ts")).unwrap();
        assert!(is_clean_verify_hooks(&dir));

        // Drop an unmanifested node_modules file -> must return false
        fs::create_dir_all(dir.join("src/node_modules/evil")).unwrap();
        fs::write(dir.join("src/node_modules/evil/index.js"), b"evil()\n").unwrap();
        assert!(!is_clean_verify_hooks(&dir));
        fs::remove_dir_all(dir.join("src/node_modules")).unwrap();
        assert!(is_clean_verify_hooks(&dir));

        // Missing pluginsHash (legacy fingerprint) -> must return false
        let fp = fs::read_to_string(dir.join(".cc-settings-hooks-fingerprint")).unwrap();
        let legacy = fp.replace("pluginsHash", "ignoredKey");
        fs::write(dir.join(".cc-settings-hooks-fingerprint"), legacy).unwrap();
        assert!(!is_clean_verify_hooks(&dir));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn dropped_rules_and_lifted_checks_delegate_to_bun() {
        let dir = make_temp("overrides");
        seed_clean_claude_dir(&dir);
        assert!(is_clean_verify_hooks(&dir));

        fs::write(
            dir.join(".cc-settings-baseline.json"),
            r#"{"personal_overrides":{"permissions":{"dropAsk":["Bash(git push*)"]}}}"#,
        )
        .unwrap();
        assert!(!is_clean_verify_hooks(&dir));
        fs::remove_file(dir.join(".cc-settings-baseline.json")).unwrap();
        assert!(is_clean_verify_hooks(&dir));

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn symlink_replacement_returns_false() {
        use std::os::unix::fs::symlink;
        let dir = make_temp("symlink");
        seed_clean_claude_dir(&dir);
        let outside = dir.join("outside.ts");
        fs::write(&outside, b"export const ok = true;\n").unwrap();
        fs::remove_file(dir.join("src/hooks/verify-hooks.ts")).unwrap();
        symlink(&outside, dir.join("src/hooks/verify-hooks.ts")).unwrap();
        assert!(!is_clean_verify_hooks(&dir));
        let _ = fs::remove_dir_all(&dir);
    }
}
