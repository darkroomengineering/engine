//! Architecture-native SIMD byte scanners (NEON on aarch64, SSE2 on x86_64)
//! with exact scalar fallback. Used across JSON lexing, TS/JS codemap scanning,
//! and shell command tokenization.

/// Find the first index of `needle` in `haystack`.
#[inline]
pub fn memchr(needle: u8, haystack: &[u8]) -> Option<usize> {
    #[cfg(target_arch = "aarch64")]
    {
        // SAFETY: NEON is mandatory on all aarch64 targets.
        unsafe { memchr_neon(needle, haystack) }
    }
    #[cfg(target_arch = "x86_64")]
    {
        // SAFETY: SSE2 is mandatory on all x86_64 targets.
        unsafe { memchr_sse2(needle, haystack) }
    }
    #[cfg(not(any(target_arch = "aarch64", target_arch = "x86_64")))]
    {
        memchr_scalar(needle, haystack)
    }
}

/// Find the first index of either `a` or `b` in `haystack`.
#[inline]
pub fn memchr2(a: u8, b: u8, haystack: &[u8]) -> Option<usize> {
    #[cfg(target_arch = "aarch64")]
    {
        unsafe { memchr2_neon(a, b, haystack) }
    }
    #[cfg(target_arch = "x86_64")]
    {
        unsafe { memchr2_sse2(a, b, haystack) }
    }
    #[cfg(not(any(target_arch = "aarch64", target_arch = "x86_64")))]
    {
        haystack.iter().position(|&c| c == a || c == b)
    }
}

/// Find the first JSON string boundary byte (`"`, `\`, or control `< 0x20`).
#[inline]
pub fn find_json_string_special(bytes: &[u8]) -> Option<usize> {
    #[cfg(target_arch = "aarch64")]
    {
        unsafe { find_json_special_neon(bytes) }
    }
    #[cfg(target_arch = "x86_64")]
    {
        unsafe { find_json_special_sse2(bytes) }
    }
    #[cfg(not(any(target_arch = "aarch64", target_arch = "x86_64")))]
    {
        bytes.iter().position(|&b| b == b'"' || b == b'\\' || b < 0x20)
    }
}

/// Count `\n` bytes in `bytes` using 16-byte SIMD vectors.
#[inline]
pub fn count_newlines(bytes: &[u8]) -> usize {
    #[cfg(target_arch = "aarch64")]
    {
        unsafe { count_newlines_neon(bytes) }
    }
    #[cfg(target_arch = "x86_64")]
    {
        unsafe { count_newlines_sse2(bytes) }
    }
    #[cfg(not(any(target_arch = "aarch64", target_arch = "x86_64")))]
    {
        bytes.iter().filter(|&&b| b == b'\n').count()
    }
}

/// Find the next shell metacharacter (`'`, `"`, `\`, `;`, `|`, `&`, `$`, `` ` ``, `\n`, `(`, `)`, `<`, `>`).
#[inline]
pub fn find_shell_meta(bytes: &[u8]) -> Option<usize> {
    #[cfg(target_arch = "aarch64")]
    {
        unsafe { find_shell_meta_neon(bytes) }
    }
    #[cfg(target_arch = "x86_64")]
    {
        unsafe { find_shell_meta_sse2(bytes) }
    }
    #[cfg(not(any(target_arch = "aarch64", target_arch = "x86_64")))]
    {
        bytes.iter().position(|&b| is_shell_meta(b))
    }
}

#[inline(always)]
pub fn is_shell_meta(b: u8) -> bool {
    matches!(
        b,
        b'\'' | b'"' | b'\\' | b';' | b'|' | b'&' | b'$' | b'`' | b'\n' | b'(' | b')' | b'<' | b'>'
    )
}

#[allow(dead_code)]
#[inline]
fn memchr_scalar(needle: u8, haystack: &[u8]) -> Option<usize> {
    haystack.iter().position(|&b| b == needle)
}

#[cfg(target_arch = "aarch64")]
#[target_feature(enable = "neon")]
unsafe fn memchr_neon(needle: u8, haystack: &[u8]) -> Option<usize> {
    use core::arch::aarch64::*;
    let len = haystack.len();
    let ptr = haystack.as_ptr();
    let v_needle = vdupq_n_u8(needle);
    let mut i = 0;
    while i + 16 <= len {
        let chunk = unsafe { vld1q_u8(ptr.add(i)) };
        let eq = vceqq_u8(chunk, v_needle);
        if vmaxvq_u8(eq) != 0 {
            let mut lanes = [0u8; 16];
            unsafe { vst1q_u8(lanes.as_mut_ptr(), eq) };
            for (k, &lane) in lanes.iter().enumerate() {
                if lane != 0 {
                    return Some(i + k);
                }
            }
        }
        i += 16;
    }
    while i < len {
        if unsafe { *ptr.add(i) } == needle {
            return Some(i);
        }
        i += 1;
    }
    None
}

#[cfg(target_arch = "aarch64")]
#[target_feature(enable = "neon")]
unsafe fn memchr2_neon(a: u8, b: u8, haystack: &[u8]) -> Option<usize> {
    use core::arch::aarch64::*;
    let len = haystack.len();
    let ptr = haystack.as_ptr();
    let va = vdupq_n_u8(a);
    let vb = vdupq_n_u8(b);
    let mut i = 0;
    while i + 16 <= len {
        let chunk = unsafe { vld1q_u8(ptr.add(i)) };
        let eq = vorrq_u8(vceqq_u8(chunk, va), vceqq_u8(chunk, vb));
        if vmaxvq_u8(eq) != 0 {
            let mut lanes = [0u8; 16];
            unsafe { vst1q_u8(lanes.as_mut_ptr(), eq) };
            for (k, &lane) in lanes.iter().enumerate() {
                if lane != 0 {
                    return Some(i + k);
                }
            }
        }
        i += 16;
    }
    while i < len {
        let c = unsafe { *ptr.add(i) };
        if c == a || c == b {
            return Some(i);
        }
        i += 1;
    }
    None
}

#[cfg(target_arch = "aarch64")]
#[target_feature(enable = "neon")]
unsafe fn find_json_special_neon(bytes: &[u8]) -> Option<usize> {
    use core::arch::aarch64::*;
    let len = bytes.len();
    let ptr = bytes.as_ptr();
    let v_quote = vdupq_n_u8(b'"');
    let v_slash = vdupq_n_u8(b'\\');
    let v_ctrl = vdupq_n_u8(0x20);
    let mut i = 0;
    while i + 16 <= len {
        let chunk = unsafe { vld1q_u8(ptr.add(i)) };
        let mask = vorrq_u8(
            vorrq_u8(vceqq_u8(chunk, v_quote), vceqq_u8(chunk, v_slash)),
            vcltq_u8(chunk, v_ctrl),
        );
        if vmaxvq_u8(mask) != 0 {
            let mut lanes = [0u8; 16];
            unsafe { vst1q_u8(lanes.as_mut_ptr(), mask) };
            for (k, &lane) in lanes.iter().enumerate() {
                if lane != 0 {
                    return Some(i + k);
                }
            }
        }
        i += 16;
    }
    while i < len {
        let b = unsafe { *ptr.add(i) };
        if b == b'"' || b == b'\\' || b < 0x20 {
            return Some(i);
        }
        i += 1;
    }
    None
}

#[cfg(target_arch = "aarch64")]
#[target_feature(enable = "neon")]
unsafe fn count_newlines_neon(bytes: &[u8]) -> usize {
    use core::arch::aarch64::*;
    let len = bytes.len();
    let ptr = bytes.as_ptr();
    let v_nl = vdupq_n_u8(b'\n');
    let v_one = vdupq_n_u8(1);
    let mut i = 0;
    let mut total: usize = 0;
    // Process up to 255 blocks of 16 bytes before horizontal sum to prevent u8 overflow.
    while i + 16 <= len {
        let mut acc = vdupq_n_u8(0);
        let mut blocks = 0;
        while i + 16 <= len && blocks < 255 {
            let chunk = unsafe { vld1q_u8(ptr.add(i)) };
            let eq = vceqq_u8(chunk, v_nl);
            acc = vaddq_u8(acc, vandq_u8(eq, v_one));
            i += 16;
            blocks += 1;
        }
        total += vaddlvq_u8(acc) as usize;
    }
    while i < len {
        if unsafe { *ptr.add(i) } == b'\n' {
            total += 1;
        }
        i += 1;
    }
    total
}

#[cfg(target_arch = "aarch64")]
#[target_feature(enable = "neon")]
unsafe fn find_shell_meta_neon(bytes: &[u8]) -> Option<usize> {
    use core::arch::aarch64::*;
    let len = bytes.len();
    let ptr = bytes.as_ptr();
    let v_sq = vdupq_n_u8(b'\'');
    let v_dq = vdupq_n_u8(b'"');
    let v_bs = vdupq_n_u8(b'\\');
    let v_semi = vdupq_n_u8(b';');
    let v_pipe = vdupq_n_u8(b'|');
    let v_amp = vdupq_n_u8(b'&');
    let v_dol = vdupq_n_u8(b'$');
    let v_bt = vdupq_n_u8(b'`');
    let v_nl = vdupq_n_u8(b'\n');
    let v_lp = vdupq_n_u8(b'(');
    let v_rp = vdupq_n_u8(b')');
    let v_lt = vdupq_n_u8(b'<');
    let v_gt = vdupq_n_u8(b'>');
    let mut i = 0;
    while i + 16 <= len {
        let c = unsafe { vld1q_u8(ptr.add(i)) };
        let m1 = vorrq_u8(
            vorrq_u8(vceqq_u8(c, v_sq), vceqq_u8(c, v_dq)),
            vorrq_u8(vceqq_u8(c, v_bs), vceqq_u8(c, v_semi)),
        );
        let m2 = vorrq_u8(
            vorrq_u8(vceqq_u8(c, v_pipe), vceqq_u8(c, v_amp)),
            vorrq_u8(vceqq_u8(c, v_dol), vceqq_u8(c, v_bt)),
        );
        let m3 = vorrq_u8(
            vorrq_u8(vceqq_u8(c, v_nl), vceqq_u8(c, v_lp)),
            vorrq_u8(
                vceqq_u8(c, v_rp),
                vorrq_u8(vceqq_u8(c, v_lt), vceqq_u8(c, v_gt)),
            ),
        );
        let mask = vorrq_u8(vorrq_u8(m1, m2), m3);
        if vmaxvq_u8(mask) != 0 {
            let mut lanes = [0u8; 16];
            unsafe { vst1q_u8(lanes.as_mut_ptr(), mask) };
            for (k, &lane) in lanes.iter().enumerate() {
                if lane != 0 {
                    return Some(i + k);
                }
            }
        }
        i += 16;
    }
    while i < len {
        if is_shell_meta(unsafe { *ptr.add(i) }) {
            return Some(i);
        }
        i += 1;
    }
    None
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "sse2")]
unsafe fn memchr_sse2(needle: u8, haystack: &[u8]) -> Option<usize> {
    use core::arch::x86_64::*;
    let len = haystack.len();
    let ptr = haystack.as_ptr();
    let v_needle = _mm_set1_epi8(needle as i8);
    let mut i = 0;
    while i + 16 <= len {
        let chunk = unsafe { _mm_loadu_si128(ptr.add(i) as *const __m128i) };
        let mask = _mm_movemask_epi8(_mm_cmpeq_epi8(chunk, v_needle)) as u32;
        if mask != 0 {
            return Some(i + mask.trailing_zeros() as usize);
        }
        i += 16;
    }
    while i < len {
        if unsafe { *ptr.add(i) } == needle {
            return Some(i);
        }
        i += 1;
    }
    None
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "sse2")]
unsafe fn memchr2_sse2(a: u8, b: u8, haystack: &[u8]) -> Option<usize> {
    use core::arch::x86_64::*;
    let len = haystack.len();
    let ptr = haystack.as_ptr();
    let va = _mm_set1_epi8(a as i8);
    let vb = _mm_set1_epi8(b as i8);
    let mut i = 0;
    while i + 16 <= len {
        let chunk = unsafe { _mm_loadu_si128(ptr.add(i) as *const __m128i) };
        let eq = _mm_or_si128(_mm_cmpeq_epi8(chunk, va), _mm_cmpeq_epi8(chunk, vb));
        let mask = _mm_movemask_epi8(eq) as u32;
        if mask != 0 {
            return Some(i + mask.trailing_zeros() as usize);
        }
        i += 16;
    }
    while i < len {
        let c = unsafe { *ptr.add(i) };
        if c == a || c == b {
            return Some(i);
        }
        i += 1;
    }
    None
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "sse2")]
unsafe fn find_json_special_sse2(bytes: &[u8]) -> Option<usize> {
    use core::arch::x86_64::*;
    let len = bytes.len();
    let ptr = bytes.as_ptr();
    let v_quote = _mm_set1_epi8(b'"' as i8);
    let v_slash = _mm_set1_epi8(b'\\' as i8);
    let v_sign = _mm_set1_epi8(-128i8);
    let v_ctrl_thresh = _mm_set1_epi8((0x20u8 ^ 0x80u8) as i8);
    let mut i = 0;
    while i + 16 <= len {
        let chunk = unsafe { _mm_loadu_si128(ptr.add(i) as *const __m128i) };
        let unsigned_lt_ctrl = _mm_cmplt_epi8(_mm_xor_si128(chunk, v_sign), v_ctrl_thresh);
        let eq = _mm_or_si128(
            _mm_or_si128(_mm_cmpeq_epi8(chunk, v_quote), _mm_cmpeq_epi8(chunk, v_slash)),
            unsigned_lt_ctrl,
        );
        let mask = _mm_movemask_epi8(eq) as u32;
        if mask != 0 {
            return Some(i + mask.trailing_zeros() as usize);
        }
        i += 16;
    }
    while i < len {
        let b = unsafe { *ptr.add(i) };
        if b == b'"' || b == b'\\' || b < 0x20 {
            return Some(i);
        }
        i += 1;
    }
    None
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "sse2")]
unsafe fn count_newlines_sse2(bytes: &[u8]) -> usize {
    use core::arch::x86_64::*;
    let len = bytes.len();
    let ptr = bytes.as_ptr();
    let v_nl = _mm_set1_epi8(b'\n' as i8);
    let mut i = 0;
    let mut total: usize = 0;
    while i + 16 <= len {
        let chunk = unsafe { _mm_loadu_si128(ptr.add(i) as *const __m128i) };
        let mask = _mm_movemask_epi8(_mm_cmpeq_epi8(chunk, v_nl)) as u32;
        total += mask.count_ones() as usize;
        i += 16;
    }
    while i < len {
        if unsafe { *ptr.add(i) } == b'\n' {
            total += 1;
        }
        i += 1;
    }
    total
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "sse2")]
unsafe fn find_shell_meta_sse2(bytes: &[u8]) -> Option<usize> {
    use core::arch::x86_64::*;
    let len = bytes.len();
    let ptr = bytes.as_ptr();
    let v_sq = _mm_set1_epi8(b'\'' as i8);
    let v_dq = _mm_set1_epi8(b'"' as i8);
    let v_bs = _mm_set1_epi8(b'\\' as i8);
    let v_semi = _mm_set1_epi8(b';' as i8);
    let v_pipe = _mm_set1_epi8(b'|' as i8);
    let v_amp = _mm_set1_epi8(b'&' as i8);
    let v_dol = _mm_set1_epi8(b'$' as i8);
    let v_bt = _mm_set1_epi8(b'`' as i8);
    let v_nl = _mm_set1_epi8(b'\n' as i8);
    let v_lp = _mm_set1_epi8(b'(' as i8);
    let v_rp = _mm_set1_epi8(b')' as i8);
    let v_lt = _mm_set1_epi8(b'<' as i8);
    let v_gt = _mm_set1_epi8(b'>' as i8);
    let mut i = 0;
    while i + 16 <= len {
        let c = unsafe { _mm_loadu_si128(ptr.add(i) as *const __m128i) };
        let m1 = _mm_or_si128(
            _mm_or_si128(_mm_cmpeq_epi8(c, v_sq), _mm_cmpeq_epi8(c, v_dq)),
            _mm_or_si128(_mm_cmpeq_epi8(c, v_bs), _mm_cmpeq_epi8(c, v_semi)),
        );
        let m2 = _mm_or_si128(
            _mm_or_si128(_mm_cmpeq_epi8(c, v_pipe), _mm_cmpeq_epi8(c, v_amp)),
            _mm_or_si128(_mm_cmpeq_epi8(c, v_dol), _mm_cmpeq_epi8(c, v_bt)),
        );
        let m3 = _mm_or_si128(
            _mm_or_si128(_mm_cmpeq_epi8(c, v_nl), _mm_cmpeq_epi8(c, v_lp)),
            _mm_or_si128(
                _mm_cmpeq_epi8(c, v_rp),
                _mm_or_si128(_mm_cmpeq_epi8(c, v_lt), _mm_cmpeq_epi8(c, v_gt)),
            ),
        );
        let mask = _mm_movemask_epi8(_mm_or_si128(_mm_or_si128(m1, m2), m3)) as u32;
        if mask != 0 {
            return Some(i + mask.trailing_zeros() as usize);
        }
        i += 16;
    }
    while i < len {
        if is_shell_meta(unsafe { *ptr.add(i) }) {
            return Some(i);
        }
        i += 1;
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn memchr_matches_scalar_across_lengths_and_positions() {
        for len in 0..=80 {
            let mut buf = vec![b'a'; len];
            assert_eq!(memchr(b'z', &buf), None);
            for pos in 0..len {
                buf[pos] = b'z';
                assert_eq!(memchr(b'z', &buf), Some(pos));
                buf[pos] = b'a';
            }
        }
    }

    #[test]
    fn count_newlines_matches_scalar_including_overflow_boundary() {
        let big = vec![b'\n'; 5000];
        assert_eq!(count_newlines(&big), 5000);
        let mixed = b"line1\nline2\n\nline4\n".repeat(17);
        let expected = mixed.iter().filter(|&&b| b == b'\n').count();
        assert_eq!(count_newlines(&mixed), expected);
    }

    #[test]
    fn find_json_special_detects_quotes_escapes_and_controls() {
        let clean = b"hello world 0123456789 abcdefghijklmnopqrstuvwxyz";
        assert_eq!(find_json_string_special(clean), None);
        for (i, &special) in [b'"', b'\\', 0x00, 0x0a, 0x1f].iter().enumerate() {
            let mut buf = clean.to_vec();
            let pos = 13 + i * 3;
            buf[pos] = special;
            assert_eq!(find_json_string_special(&buf), Some(pos));
        }
    }

    #[test]
    fn find_shell_meta_matches_scalar() {
        let plain = b"git status --short --branch src/lib/foo.ts";
        assert_eq!(find_shell_meta(plain), None);
        for &meta in b"'\"\\;|&$`\n()<>" {
            let mut buf = plain.to_vec();
            buf[21] = meta;
            assert_eq!(find_shell_meta(&buf), Some(21));
        }
    }
}
