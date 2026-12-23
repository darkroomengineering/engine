//! SIMD-accelerated TypeScript / JavaScript lexer for the native codemap engine.
//! Preserves 1-based line numbers and leading JSDoc / line comments so symbol
//! extraction, call graphs, and reference scans never confuse strings or comments
//! with real code.

use crate::simd::{count_newlines, memchr, memchr2};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TokKind {
    Ident,
    String,
    Number,
    LParen,
    RParen,
    LBrace,
    RBrace,
    LBracket,
    RBracket,
    LAngle,
    RAngle,
    Comma,
    Colon,
    Semi,
    Dot,
    Eq,
    Arrow,
    Question,
    Other,
}

#[derive(Debug, Clone)]
pub struct Token {
    pub kind: TokKind,
    pub text: String,
    pub line: usize,
    pub start: usize,
    pub end: usize,
    /// Flattened leading comment immediately above/before this token, if any.
    pub leading_doc: Option<String>,
}

pub fn lex(src: &str) -> Vec<Token> {
    let bytes = src.as_bytes();
    let len = bytes.len();
    let mut tokens = Vec::with_capacity(len / 6 + 8);
    let mut i = 0;
    let mut line: usize = 1;
    let mut pending_doc: Option<String> = None;

    while i < len {
        let b = bytes[i];
        // Whitespace
        if matches!(b, b' ' | b'\t' | b'\r' | b'\n') {
            if b == b'\n' {
                line += 1;
            }
            i += 1;
            continue;
        }
        // Line comment `// ...`
        if b == b'/' && i + 1 < len && bytes[i + 1] == b'/' {
            let cstart = i;
            i += 2;
            let nl = memchr(b'\n', &bytes[i..]).map(|rel| i + rel).unwrap_or(len);
            let raw = &src[cstart..nl];
            pending_doc = clean_comment(raw);
            i = nl;
            continue;
        }
        // Block comment `/* ... */`
        if b == b'/' && i + 1 < len && bytes[i + 1] == b'*' {
            let cstart = i;
            i += 2;
            while i + 1 < len {
                if let Some(rel) = memchr(b'*', &bytes[i..]) {
                    let pos = i + rel;
                    line += count_newlines(&bytes[i..pos]);
                    if pos + 1 < len && bytes[pos + 1] == b'/' {
                        i = pos + 2;
                        break;
                    }
                    i = pos + 1;
                } else {
                    line += count_newlines(&bytes[i..]);
                    i = len;
                    break;
                }
            }
            let raw = &src[cstart..i.min(len)];
            pending_doc = clean_comment(raw);
            continue;
        }
        // Shebang `#!...`
        if i == 0 && b == b'#' && i + 1 < len && bytes[i + 1] == b'!' {
            let nl = memchr(b'\n', &bytes[i..]).map(|rel| i + rel).unwrap_or(len);
            i = nl;
            continue;
        }
        // Strings `'...'` or `"..."`
        if b == b'\'' || b == b'"' {
            let quote = b;
            let start = i;
            let start_line = line;
            i += 1;
            let mut val = String::new();
            while i < len {
                if let Some(rel) = memchr2(quote, b'\\', &bytes[i..]) {
                    let pos = i + rel;
                    val.push_str(&src[i..pos]);
                    line += count_newlines(&bytes[i..pos]);
                    if bytes[pos] == b'\\' {
                        if pos + 1 < len {
                            if let Some(ch) = src[pos + 1..].chars().next() {
                                if ch == '\n' {
                                    line += 1;
                                }
                                val.push(ch);
                                i = pos + 1 + ch.len_utf8();
                            } else {
                                i = len;
                            }
                        } else {
                            i = len;
                        }
                    } else {
                        i = pos + 1;
                        break;
                    }
                } else {
                    val.push_str(&src[i..]);
                    line += count_newlines(&bytes[i..]);
                    i = len;
                }
            }
            tokens.push(Token {
                kind: TokKind::String,
                text: val,
                line: start_line,
                start,
                end: i,
                leading_doc: pending_doc.take(),
            });
            continue;
        }
        // Template literal `` `...` ``
        if b == b'`' {
            let start = i;
            let start_line = line;
            i += 1;
            let mut depth = 0usize;
            while i < len {
                let c = bytes[i];
                if c == b'\\' && i + 1 < len {
                    if let Some(ch) = src[i + 1..].chars().next() {
                        if ch == '\n' {
                            line += 1;
                        }
                        i += 1 + ch.len_utf8();
                    } else {
                        i = len;
                    }
                    continue;
                }
                if c == b'\n' {
                    line += 1;
                }
                if depth == 0 {
                    if c == b'`' {
                        i += 1;
                        break;
                    }
                    if c == b'$' && i + 1 < len && bytes[i + 1] == b'{' {
                        depth = 1;
                        i += 2;
                        continue;
                    }
                } else if c == b'{' {
                    depth += 1;
                } else if c == b'}' {
                    depth -= 1;
                }
                i += 1;
            }
            let end_inner = if i > start + 1 && bytes[i - 1] == b'`' {
                i - 1
            } else {
                i
            };
            tokens.push(Token {
                kind: TokKind::String,
                text: src[start + 1..end_inner].to_string(),
                line: start_line,
                start,
                end: i,
                leading_doc: pending_doc.take(),
            });
            continue;
        }
        // Identifiers & keywords
        if is_ident_start(b) {
            let start = i;
            i += 1;
            while i < len && is_ident_continue(bytes[i]) {
                i += 1;
            }
            tokens.push(Token {
                kind: TokKind::Ident,
                text: src[start..i].to_string(),
                line,
                start,
                end: i,
                leading_doc: pending_doc.take(),
            });
            continue;
        }
        // Numbers
        if b.is_ascii_digit() {
            let start = i;
            i += 1;
            while i < len && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_' || bytes[i] == b'.') {
                i += 1;
            }
            tokens.push(Token {
                kind: TokKind::Number,
                text: src[start..i].to_string(),
                line,
                start,
                end: i,
                leading_doc: pending_doc.take(),
            });
            continue;
        }
        // Arrow `=>`
        if b == b'=' && i + 1 < len && bytes[i + 1] == b'>' {
            tokens.push(Token {
                kind: TokKind::Arrow,
                text: "=>".to_string(),
                line,
                start: i,
                end: i + 2,
                leading_doc: pending_doc.take(),
            });
            i += 2;
            continue;
        }
        // Regex literal heuristic after operators/keywords/delimiters
        if b == b'/' && looks_like_regex_start(&tokens) {
            let start = i;
            let start_line = line;
            let mut j = i + 1;
            let mut in_class = false;
            let mut closed = false;
            while j < len {
                let c = bytes[j];
                if c == b'\n' {
                    break;
                }
                if c == b'\\' && j + 1 < len {
                    j += 2;
                    continue;
                }
                if c == b'[' {
                    in_class = true;
                } else if c == b']' {
                    in_class = false;
                } else if c == b'/' && !in_class {
                    j += 1;
                    while j < len && bytes[j].is_ascii_alphabetic() {
                        j += 1;
                    }
                    closed = true;
                    break;
                }
                j += 1;
            }
            if closed {
                tokens.push(Token {
                    kind: TokKind::Other,
                    text: src[start..j].to_string(),
                    line: start_line,
                    start,
                    end: j,
                    leading_doc: pending_doc.take(),
                });
                i = j;
                continue;
            }
        }

        let kind = match b {
            b'(' => TokKind::LParen,
            b')' => TokKind::RParen,
            b'{' => TokKind::LBrace,
            b'}' => TokKind::RBrace,
            b'[' => TokKind::LBracket,
            b']' => TokKind::RBracket,
            b'<' => TokKind::LAngle,
            b'>' => TokKind::RAngle,
            b',' => TokKind::Comma,
            b':' => TokKind::Colon,
            b';' => TokKind::Semi,
            b'.' => TokKind::Dot,
            b'=' => TokKind::Eq,
            b'?' => TokKind::Question,
            _ => TokKind::Other,
        };
        tokens.push(Token {
            kind,
            text: (b as char).to_string(),
            line,
            start: i,
            end: i + 1,
            leading_doc: pending_doc.take(),
        });
        i += 1;
    }

    tokens
}

#[inline]
fn is_ident_start(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_' || b == b'$' || b >= 0x80
}

#[inline]
fn is_ident_continue(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'$' || b >= 0x80
}

fn looks_like_regex_start(tokens: &[Token]) -> bool {
    let Some(prev) = tokens.last() else {
        return true;
    };
    match prev.kind {
        TokKind::LParen
        | TokKind::LBrace
        | TokKind::LBracket
        | TokKind::Comma
        | TokKind::Colon
        | TokKind::Semi
        | TokKind::Eq
        | TokKind::Arrow
        | TokKind::Question
        | TokKind::Other => true,
        TokKind::Ident => matches!(
            prev.text.as_str(),
            "return" | "case" | "throw" | "in" | "of" | "typeof" | "void" | "delete" | "await" | "yield"
        ),
        _ => false,
    }
}

fn clean_comment(raw: &str) -> Option<String> {
    let trimmed = raw
        .trim_start_matches("/**")
        .trim_start_matches("/*")
        .trim_end_matches("*/");
    let joined: Vec<&str> = trimmed
        .lines()
        .map(|l| {
            let s = l.trim();
            let s = s.strip_prefix('*').map(str::trim).unwrap_or(s);
            let s = s.strip_prefix("//").map(str::trim).unwrap_or(s);
            s
        })
        .filter(|s| !s.is_empty())
        .collect();
    if joined.is_empty() {
        None
    } else {
        Some(joined.join(" "))
    }
}
