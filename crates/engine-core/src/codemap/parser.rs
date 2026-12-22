//! Lightweight TS/JS declaration, import/alias, call-site, and identifier
//! extractor built on top of the SIMD lexer.

use super::lexer::{lex, TokKind, Token};
use std::collections::HashMap;

#[derive(Debug, Clone)]
pub struct SymbolInfo {
    pub name: String,
    pub kind: &'static str,
    pub file: String,
    pub line: usize,
    pub exported: bool,
    pub signature: Option<String>,
    pub doc: Option<String>,
    /// Token index range `[body_start, body_end)` for callee extraction.
    pub body_start: usize,
    pub body_end: usize,
    /// Token index of the declared identifier itself.
    pub name_tok: usize,
}

#[derive(Debug, Clone)]
pub struct ImportDecl {
    pub specifier: String,
    pub is_reexport: bool,
    /// `(imported_name, local_name)` pairs for named imports (`import { a as b }`).
    pub bindings: Vec<(String, String)>,
    /// Default import local name, if any (`import foo from "./a"`).
    pub default_local: Option<String>,
    /// Namespace import local name, if any (`import * as ns from "./a"`).
    pub namespace_local: Option<String>,
}

#[derive(Debug, Clone)]
pub struct CallSite {
    pub from: String,
    pub callee: String,
    /// Receiver identifier when called as `receiver.method(...)`.
    pub receiver: Option<String>,
    /// Resolved class name when `receiver` is known to hold `new ClassName(...)`.
    pub receiver_class: Option<String>,
    pub line: usize,
    pub tok_idx: usize,
}

#[derive(Debug, Clone)]
pub struct IdentUse {
    pub name: String,
    /// If preceded by `.`, the preceding identifier (`box.use` -> receiver `Some("box")`).
    pub receiver: Option<String>,
    pub receiver_class: Option<String>,
    pub line: usize,
    pub tok_idx: usize,
    pub is_import_spec: bool,
}

#[derive(Debug, Clone)]
pub struct ParsedFile {
    pub rel_path: String,
    pub abs_path: String,
    pub lines: Vec<String>,
    pub tokens: Vec<Token>,
    pub symbols: Vec<SymbolInfo>,
    pub imports: Vec<ImportDecl>,
    pub calls: Vec<CallSite>,
    pub uses: Vec<IdentUse>,
    /// Local variable -> class name bindings (`const box = new Box<string>()`).
    pub instance_types: HashMap<String, String>,
}

pub fn parse_file(rel_path: String, abs_path: String, src: &str) -> ParsedFile {
    let tokens = lex(src);
    let lines: Vec<String> = src.lines().map(|l| l.trim().to_string()).collect();
    let mut symbols = Vec::new();
    let mut imports = Vec::new();
    let mut instance_types: HashMap<String, String> = HashMap::new();

    // First pass: collect top-level declarations, imports, and `const x = new Cls(...)` bindings.
    let mut i = 0;
    let mut brace_depth: usize = 0;
    while i < tokens.len() {
        match tokens[i].kind {
            TokKind::LBrace => {
                brace_depth += 1;
                i += 1;
                continue;
            }
            TokKind::RBrace => {
                brace_depth = brace_depth.saturating_sub(1);
                i += 1;
                continue;
            }
            _ => {}
        }

        if brace_depth == 0 && tokens[i].kind == TokKind::Ident {
            let word = tokens[i].text.as_str();
            if word == "import" {
                if let Some((decl, next_i)) = parse_import(&tokens, i) {
                    imports.push(decl);
                    i = next_i;
                    continue;
                }
            } else if word == "export" {
                let doc = tokens[i].leading_doc.clone();
                if let Some((decl, next_i)) = parse_reexport(&tokens, i) {
                    imports.push(decl);
                    i = next_i;
                    continue;
                }
                // `export [default] [async] [declare] ...`
                let mut j = i + 1;
                if j < tokens.len() && tokens[j].kind == TokKind::Ident && tokens[j].text == "default" {
                    j += 1;
                }
                if j < tokens.len() && tokens[j].kind == TokKind::Ident && tokens[j].text == "declare" {
                    j += 1;
                }
                if let Some(next_i) = parse_top_decl(
                    &tokens,
                    src,
                    &rel_path,
                    j,
                    true,
                    doc,
                    &mut symbols,
                    &mut instance_types,
                ) {
                    i = next_i;
                    continue;
                }
            } else if matches!(
                word,
                "async" | "function" | "class" | "abstract" | "interface" | "type" | "enum" | "const" | "let" | "var" | "declare"
            ) {
                let doc = tokens[i].leading_doc.clone();
                let mut j = i;
                if tokens[j].text == "declare" {
                    j += 1;
                }
                if let Some(next_i) = parse_top_decl(
                    &tokens,
                    src,
                    &rel_path,
                    j,
                    false,
                    doc,
                    &mut symbols,
                    &mut instance_types,
                ) {
                    i = next_i;
                    continue;
                }
            }
        }

        // Also catch local `const x = new Foo(...)` inside functions.
        if tokens[i].kind == TokKind::Ident
            && matches!(tokens[i].text.as_str(), "const" | "let" | "var")
        {
            scan_instance_binding(&tokens, i + 1, &mut instance_types);
        }

        i += 1;
    }

    // Second pass: collect all call sites and identifier uses with enclosing symbol names.
    let (calls, uses) = collect_calls_and_uses(&tokens, &symbols, &instance_types);

    ParsedFile {
        rel_path,
        abs_path,
        lines,
        tokens,
        symbols,
        imports,
        calls,
        uses,
        instance_types,
    }
}

fn scan_instance_binding(tokens: &[Token], start: usize, out: &mut HashMap<String, String>) {
    let Some(name_tok) = tokens.get(start) else {
        return;
    };
    if name_tok.kind != TokKind::Ident {
        return;
    }
    let var_name = name_tok.text.clone();
    let mut k = start + 1;
    // Optional type annotation `: Box<string>`
    if k < tokens.len() && tokens[k].kind == TokKind::Colon {
        k += 1;
        if k < tokens.len() && tokens[k].kind == TokKind::Ident {
            out.insert(var_name.clone(), tokens[k].text.clone());
        }
        while k < tokens.len() && tokens[k].kind != TokKind::Eq && tokens[k].kind != TokKind::Semi {
            k += 1;
        }
    }
    if k < tokens.len() && tokens[k].kind == TokKind::Eq {
        k += 1;
        if k + 1 < tokens.len()
            && tokens[k].kind == TokKind::Ident
            && tokens[k].text == "new"
            && tokens[k + 1].kind == TokKind::Ident
        {
            out.insert(var_name, tokens[k + 1].text.clone());
        }
    }
}

fn parse_import(tokens: &[Token], start: usize) -> Option<(ImportDecl, usize)> {
    let mut i = start + 1;
    // Dynamic import `import("...")` is not an ImportDeclaration.
    if i < tokens.len() && tokens[i].kind == TokKind::LParen {
        return None;
    }
    // `import type ...`
    if i < tokens.len() && tokens[i].kind == TokKind::Ident && tokens[i].text == "type" {
        if i + 1 < tokens.len() && tokens[i + 1].text != "from" {
            i += 1;
        }
    }
    // Side-effect import `import "mod";`
    if i < tokens.len() && tokens[i].kind == TokKind::String {
        let spec = tokens[i].text.clone();
        i += 1;
        if i < tokens.len() && tokens[i].kind == TokKind::Semi {
            i += 1;
        }
        return Some((
            ImportDecl {
                specifier: spec,
                is_reexport: false,
                bindings: Vec::new(),
                default_local: None,
                namespace_local: None,
            },
            i,
        ));
    }

    let mut bindings = Vec::new();
    let mut default_local = None;
    let mut namespace_local = None;

    while i < tokens.len() {
        if tokens[i].kind == TokKind::Ident && tokens[i].text == "from" {
            i += 1;
            if i < tokens.len() && tokens[i].kind == TokKind::String {
                let spec = tokens[i].text.clone();
                i += 1;
                if i < tokens.len() && tokens[i].kind == TokKind::Semi {
                    i += 1;
                }
                return Some((
                    ImportDecl {
                        specifier: spec,
                        is_reexport: false,
                        bindings,
                        default_local,
                        namespace_local,
                    },
                    i,
                ));
            }
            return None;
        }
        if tokens[i].kind == TokKind::LBrace {
            i += 1;
            while i < tokens.len() && tokens[i].kind != TokKind::RBrace {
                if tokens[i].kind == TokKind::Ident && tokens[i].text == "type" {
                    if i + 1 < tokens.len()
                        && tokens[i + 1].kind == TokKind::Ident
                        && tokens[i + 1].text != "as"
                    {
                        i += 1;
                    }
                }
                if i < tokens.len() && tokens[i].kind == TokKind::Ident {
                    let imported = tokens[i].text.clone();
                    i += 1;
                    let local = if i + 1 < tokens.len()
                        && tokens[i].kind == TokKind::Ident
                        && tokens[i].text == "as"
                        && tokens[i + 1].kind == TokKind::Ident
                    {
                        let alias = tokens[i + 1].text.clone();
                        i += 2;
                        alias
                    } else {
                        imported.clone()
                    };
                    bindings.push((imported, local));
                } else {
                    i += 1;
                }
                if i < tokens.len() && tokens[i].kind == TokKind::Comma {
                    i += 1;
                }
            }
            if i < tokens.len() && tokens[i].kind == TokKind::RBrace {
                i += 1;
            }
            continue;
        }
        if tokens[i].text == "*"
            && i + 2 < tokens.len()
            && tokens[i + 1].kind == TokKind::Ident
            && tokens[i + 1].text == "as"
            && tokens[i + 2].kind == TokKind::Ident
        {
            namespace_local = Some(tokens[i + 2].text.clone());
            i += 3;
            continue;
        }
        if tokens[i].kind == TokKind::Ident && default_local.is_none() {
            default_local = Some(tokens[i].text.clone());
        }
        if tokens[i].kind == TokKind::Semi {
            return None;
        }
        i += 1;
    }
    None
}

fn parse_reexport(tokens: &[Token], start: usize) -> Option<(ImportDecl, usize)> {
    // `export { ... } from "..."` or `export * [as x] from "..."` or `export type { ... } from "..."`
    let mut i = start + 1;
    if i < tokens.len() && tokens[i].kind == TokKind::Ident && tokens[i].text == "type" {
        if i + 1 < tokens.len() && (tokens[i + 1].kind == TokKind::LBrace || tokens[i + 1].text == "*") {
            i += 1;
        }
    }
    if i >= tokens.len() || (tokens[i].kind != TokKind::LBrace && tokens[i].text != "*") {
        return None;
    }
    let mut bindings = Vec::new();
    if tokens[i].kind == TokKind::LBrace {
        i += 1;
        while i < tokens.len() && tokens[i].kind != TokKind::RBrace {
            if tokens[i].kind == TokKind::Ident {
                let name = tokens[i].text.clone();
                i += 1;
                let alias = if i + 1 < tokens.len()
                    && tokens[i].kind == TokKind::Ident
                    && tokens[i].text == "as"
                    && tokens[i + 1].kind == TokKind::Ident
                {
                    let a = tokens[i + 1].text.clone();
                    i += 2;
                    a
                } else {
                    name.clone()
                };
                bindings.push((name, alias));
            } else {
                i += 1;
            }
        }
        if i < tokens.len() && tokens[i].kind == TokKind::RBrace {
            i += 1;
        }
    } else {
        // `*` or `* as ns`
        i += 1;
        if i + 1 < tokens.len() && tokens[i].text == "as" {
            i += 2;
        }
    }
    if i + 1 < tokens.len()
        && tokens[i].kind == TokKind::Ident
        && tokens[i].text == "from"
        && tokens[i + 1].kind == TokKind::String
    {
        let spec = tokens[i + 1].text.clone();
        i += 2;
        if i < tokens.len() && tokens[i].kind == TokKind::Semi {
            i += 1;
        }
        return Some((
            ImportDecl {
                specifier: spec,
                is_reexport: true,
                bindings,
                default_local: None,
                namespace_local: None,
            },
            i,
        ));
    }
    None
}

#[allow(clippy::too_many_arguments)]
fn parse_top_decl(
    tokens: &[Token],
    src: &str,
    rel_path: &str,
    start: usize,
    exported: bool,
    outer_doc: Option<String>,
    symbols: &mut Vec<SymbolInfo>,
    instance_types: &mut HashMap<String, String>,
) -> Option<usize> {
    if start >= tokens.len() || tokens[start].kind != TokKind::Ident {
        return None;
    }
    let mut i = start;
    let doc = outer_doc.or_else(|| tokens[i].leading_doc.clone());
    if tokens[i].text == "async" || tokens[i].text == "abstract" {
        i += 1;
        if i >= tokens.len() || tokens[i].kind != TokKind::Ident {
            return None;
        }
    }
    match tokens[i].text.as_str() {
        "function" => {
            i += 1;
            if i < tokens.len() && tokens[i].text == "*" {
                i += 1;
            }
            if i >= tokens.len() || tokens[i].kind != TokKind::Ident {
                return None;
            }
            let name_tok = i;
            let name = tokens[i].text.clone();
            let line = tokens[start].line;
            i += 1;
            i = skip_generics(tokens, i);
            let (sig, after_sig) = extract_fn_signature(tokens, src, &name, i);
            let body_start = after_sig;
            let body_end = skip_block_or_semi(tokens, after_sig);
            symbols.push(SymbolInfo {
                name,
                kind: "function",
                file: rel_path.to_string(),
                line,
                exported,
                signature: sig,
                doc,
                body_start,
                body_end,
                name_tok,
            });
            Some(body_end)
        }
        "class" => {
            i += 1;
            if i >= tokens.len() || tokens[i].kind != TokKind::Ident {
                return None;
            }
            let name_tok = i;
            let cls = tokens[i].text.clone();
            let line = tokens[start].line;
            i += 1;
            while i < tokens.len() && tokens[i].kind != TokKind::LBrace {
                i += 1;
            }
            let body_start = i;
            let body_end = skip_balanced(tokens, i, TokKind::LBrace, TokKind::RBrace);
            symbols.push(SymbolInfo {
                name: cls.clone(),
                kind: "class",
                file: rel_path.to_string(),
                line,
                exported,
                signature: None,
                doc,
                body_start,
                body_end,
                name_tok,
            });
            // Extract class methods inside `{ ... }`
            extract_class_methods(tokens, src, rel_path, &cls, body_start + 1, body_end.saturating_sub(1), symbols);
            Some(body_end)
        }
        "interface" => {
            i += 1;
            if i >= tokens.len() || tokens[i].kind != TokKind::Ident {
                return None;
            }
            let name_tok = i;
            let name = tokens[i].text.clone();
            let line = tokens[start].line;
            while i < tokens.len() && tokens[i].kind != TokKind::LBrace {
                i += 1;
            }
            let body_end = skip_balanced(tokens, i, TokKind::LBrace, TokKind::RBrace);
            symbols.push(SymbolInfo {
                name,
                kind: "interface",
                file: rel_path.to_string(),
                line,
                exported,
                signature: None,
                doc,
                body_start: i,
                body_end,
                name_tok,
            });
            Some(body_end)
        }
        "type" => {
            i += 1;
            if i >= tokens.len() || tokens[i].kind != TokKind::Ident {
                return None;
            }
            let name_tok = i;
            let name = tokens[i].text.clone();
            let line = tokens[start].line;
            let body_end = skip_statement(tokens, i);
            symbols.push(SymbolInfo {
                name,
                kind: "type",
                file: rel_path.to_string(),
                line,
                exported,
                signature: None,
                doc,
                body_start: i,
                body_end,
                name_tok,
            });
            Some(body_end)
        }
        "enum" => {
            i += 1;
            if i >= tokens.len() || tokens[i].kind != TokKind::Ident {
                return None;
            }
            let name_tok = i;
            let name = tokens[i].text.clone();
            let line = tokens[start].line;
            while i < tokens.len() && tokens[i].kind != TokKind::LBrace {
                i += 1;
            }
            let body_end = skip_balanced(tokens, i, TokKind::LBrace, TokKind::RBrace);
            symbols.push(SymbolInfo {
                name,
                kind: "enum",
                file: rel_path.to_string(),
                line,
                exported,
                signature: None,
                doc,
                body_start: i,
                body_end,
                name_tok,
            });
            Some(body_end)
        }
        "const" | "let" | "var" => {
            i += 1;
            if i >= tokens.len() || tokens[i].kind != TokKind::Ident {
                return None;
            }
            scan_instance_binding(tokens, i, instance_types);
            let name_tok = i;
            let name = tokens[i].text.clone();
            let var_line = tokens[i].line;
            let mut k = i + 1;
            // Skip optional type annotation
            if k < tokens.len() && tokens[k].kind == TokKind::Colon {
                k += 1;
                let mut depth = 0usize;
                while k < tokens.len() {
                    match tokens[k].kind {
                        TokKind::LParen | TokKind::LBrace | TokKind::LBracket | TokKind::LAngle => depth += 1,
                        TokKind::RParen | TokKind::RBrace | TokKind::RBracket | TokKind::RAngle => {
                            depth = depth.saturating_sub(1)
                        }
                        TokKind::Eq | TokKind::Semi if depth == 0 => break,
                        _ => {}
                    }
                    k += 1;
                }
            }
            let mut is_fn = false;
            let mut sig = None;
            let mut init_line = var_line;
            let mut body_start = k;
            if k < tokens.len() && tokens[k].kind == TokKind::Eq {
                k += 1;
                let init_pos = k;
                if k < tokens.len() && tokens[k].kind == TokKind::Ident && tokens[k].text == "async" {
                    k += 1;
                }
                if k < tokens.len() && tokens[k].kind == TokKind::Ident && tokens[k].text == "function" {
                    is_fn = true;
                    init_line = tokens[init_pos].line;
                    k += 1;
                    if k < tokens.len() && tokens[k].kind == TokKind::Ident {
                        k += 1;
                    }
                    k = skip_generics(tokens, k);
                    let (s, after) = extract_fn_signature(tokens, src, &name, k);
                    sig = s;
                    body_start = after;
                } else {
                    let g = skip_generics(tokens, k);
                    if g < tokens.len() && tokens[g].kind == TokKind::LParen {
                        let rp = skip_balanced(tokens, g, TokKind::LParen, TokKind::RParen);
                        let mut arrow_check = rp;
                        if arrow_check < tokens.len() && tokens[arrow_check].kind == TokKind::Colon {
                            arrow_check += 1;
                            let mut d = 0usize;
                            while arrow_check < tokens.len() {
                                match tokens[arrow_check].kind {
                                    TokKind::LParen | TokKind::LBrace | TokKind::LBracket | TokKind::LAngle => d += 1,
                                    TokKind::RParen | TokKind::RBrace | TokKind::RBracket | TokKind::RAngle => {
                                        d = d.saturating_sub(1)
                                    }
                                    TokKind::Arrow if d == 0 => break,
                                    TokKind::Semi if d == 0 => break,
                                    _ => {}
                                }
                                arrow_check += 1;
                            }
                        }
                        if arrow_check < tokens.len() && tokens[arrow_check].kind == TokKind::Arrow {
                            is_fn = true;
                            init_line = tokens[init_pos].line;
                            let (s, after) = extract_fn_signature(tokens, src, &name, g);
                            sig = s;
                            body_start = after;
                        }
                    }
                }
            }
            let body_end = skip_statement(tokens, i);
            symbols.push(SymbolInfo {
                name,
                kind: if is_fn { "function" } else { "variable" },
                file: rel_path.to_string(),
                line: if is_fn { init_line } else { var_line },
                exported,
                signature: sig,
                doc,
                body_start,
                body_end,
                name_tok,
            });
            Some(body_end)
        }
        _ => None,
    }
}

fn extract_class_methods(
    tokens: &[Token],
    src: &str,
    rel_path: &str,
    cls: &str,
    start: usize,
    end: usize,
    symbols: &mut Vec<SymbolInfo>,
) {
    let mut i = start;
    let mut depth = 0usize;
    while i < end {
        match tokens[i].kind {
            TokKind::LBrace => {
                depth += 1;
                i += 1;
                continue;
            }
            TokKind::RBrace => {
                depth = depth.saturating_sub(1);
                i += 1;
                continue;
            }
            _ => {}
        }
        if depth == 0 && tokens[i].kind == TokKind::Ident {
            let doc = tokens[i].leading_doc.clone();
            let line = tokens[i].line;
            let mut j = i;
            while j < end
                && tokens[j].kind == TokKind::Ident
                && matches!(
                    tokens[j].text.as_str(),
                    "public" | "private" | "protected" | "static" | "async" | "override" | "readonly" | "get" | "set"
                )
            {
                j += 1;
            }
            if j < end && tokens[j].kind == TokKind::Ident && tokens[j].text != "constructor" {
                let name_tok = j;
                let mname = tokens[j].text.clone();
                let k = skip_generics(tokens, j + 1);
                if k < end && tokens[k].kind == TokKind::LParen {
                    let (sig, after) = extract_fn_signature(tokens, src, &mname, k);
                    if after < end && tokens[after].kind == TokKind::LBrace {
                        let body_end = skip_balanced(tokens, after, TokKind::LBrace, TokKind::RBrace);
                        symbols.push(SymbolInfo {
                            name: format!("{cls}.{mname}"),
                            kind: "method",
                            file: rel_path.to_string(),
                            line,
                            exported: false,
                            signature: sig,
                            doc,
                            body_start: after,
                            body_end,
                            name_tok,
                        });
                        i = body_end;
                        continue;
                    }
                }
            }
        }
        i += 1;
    }
}

fn skip_generics(tokens: &[Token], mut i: usize) -> usize {
    if i < tokens.len() && tokens[i].kind == TokKind::LAngle {
        let mut depth = 1usize;
        i += 1;
        while i < tokens.len() && depth > 0 {
            match tokens[i].kind {
                TokKind::LAngle => depth += 1,
                TokKind::RAngle => depth -= 1,
                _ => {}
            }
            i += 1;
        }
    }
    i
}

fn extract_fn_signature(tokens: &[Token], src: &str, name: &str, lparen: usize) -> (Option<String>, usize) {
    if lparen >= tokens.len() || tokens[lparen].kind != TokKind::LParen {
        return (None, lparen);
    }
    let after_rparen = skip_balanced(tokens, lparen, TokKind::LParen, TokKind::RParen);
    let params_slice = if after_rparen > lparen + 1 {
        let p_start = tokens[lparen].end;
        let p_end = tokens[after_rparen - 1].start;
        src[p_start..p_end].trim()
    } else {
        ""
    };
    let mut after = after_rparen;
    let mut ret = String::new();
    if after < tokens.len() && tokens[after].kind == TokKind::Colon {
        let ret_start = tokens[after].end;
        after += 1;
        let mut depth = 0usize;
        while after < tokens.len() {
            match tokens[after].kind {
                TokKind::LParen | TokKind::LBracket | TokKind::LAngle => depth += 1,
                TokKind::RParen | TokKind::RBracket | TokKind::RAngle => depth = depth.saturating_sub(1),
                TokKind::LBrace | TokKind::Arrow | TokKind::Semi if depth == 0 => break,
                _ => {}
            }
            after += 1;
        }
        if after > after_rparen + 1 {
            let ret_end = tokens[after - 1].end;
            let raw_ret = src[ret_start..ret_end].trim();
            if !raw_ret.is_empty() {
                ret = format!(": {raw_ret}");
            }
        }
    }
    let sig = format!("{name}({params_slice}){ret}");
    (Some(sig.trim().to_string()), after)
}

fn skip_balanced(tokens: &[Token], start: usize, open: TokKind, close: TokKind) -> usize {
    if start >= tokens.len() || tokens[start].kind != open {
        return start;
    }
    let mut depth = 1usize;
    let mut i = start + 1;
    while i < tokens.len() && depth > 0 {
        if tokens[i].kind == open {
            depth += 1;
        } else if tokens[i].kind == close {
            depth -= 1;
        }
        i += 1;
    }
    i
}

fn skip_block_or_semi(tokens: &[Token], mut i: usize) -> usize {
    if i < tokens.len() && tokens[i].kind == TokKind::LBrace {
        return skip_balanced(tokens, i, TokKind::LBrace, TokKind::RBrace);
    }
    while i < tokens.len() {
        if tokens[i].kind == TokKind::Semi {
            return i + 1;
        }
        if tokens[i].kind == TokKind::LBrace {
            return skip_balanced(tokens, i, TokKind::LBrace, TokKind::RBrace);
        }
        i += 1;
    }
    i
}

fn skip_statement(tokens: &[Token], start: usize) -> usize {
    let mut i = start;
    let mut depth = 0usize;
    while i < tokens.len() {
        match tokens[i].kind {
            TokKind::LParen | TokKind::LBrace | TokKind::LBracket => depth += 1,
            TokKind::RParen | TokKind::RBrace | TokKind::RBracket => {
                depth = depth.saturating_sub(1);
                if depth == 0 && tokens[i].kind == TokKind::RBrace {
                    // End of block initializer / arrow function body
                    if i + 1 < tokens.len() && tokens[i + 1].kind == TokKind::Semi {
                        return i + 2;
                    }
                    return i + 1;
                }
            }
            TokKind::Semi if depth == 0 => return i + 1,
            _ => {}
        }
        i += 1;
    }
    i
}

fn enclosing_symbol(tok_idx: usize, symbols: &[SymbolInfo]) -> String {
    // Pick the innermost symbol whose [body_start, body_end) covers tok_idx.
    let mut best: Option<&SymbolInfo> = None;
    for sym in symbols {
        if tok_idx >= sym.body_start && tok_idx < sym.body_end {
            match best {
                None => best = Some(sym),
                Some(prev) => {
                    if (sym.body_end - sym.body_start) <= (prev.body_end - prev.body_start) {
                        best = Some(sym);
                    }
                }
            }
        }
    }
    match best {
        Some(sym) => {
            if let Some(dot) = sym.name.rfind('.') {
                sym.name[dot + 1..].to_string()
            } else {
                sym.name.clone()
            }
        }
        None => "<module>".to_string(),
    }
}

fn collect_calls_and_uses(
    tokens: &[Token],
    symbols: &[SymbolInfo],
    instance_types: &HashMap<String, String>,
) -> (Vec<CallSite>, Vec<IdentUse>) {
    let mut calls = Vec::new();
    let mut uses = Vec::new();
    let mut in_import = false;

    for (idx, tok) in tokens.iter().enumerate() {
        if tok.kind == TokKind::Ident && tok.text == "import" && tokens.get(idx + 1).map(|t| &t.kind) != Some(&TokKind::LParen) {
            in_import = true;
        }
        if in_import && (tok.kind == TokKind::Semi || (idx > 0 && tokens[idx - 1].kind == TokKind::String && tok.line > tokens[idx - 1].line)) {
            in_import = false;
        }
        if tok.kind != TokKind::Ident {
            continue;
        }
        if is_js_keyword(&tok.text) {
            continue;
        }

        let receiver = if idx >= 2 && tokens[idx - 1].kind == TokKind::Dot && tokens[idx - 2].kind == TokKind::Ident {
            Some(tokens[idx - 2].text.clone())
        } else {
            None
        };
        let receiver_class = receiver
            .as_ref()
            .and_then(|r| instance_types.get(r))
            .cloned();

        uses.push(IdentUse {
            name: tok.text.clone(),
            receiver: receiver.clone(),
            receiver_class: receiver_class.clone(),
            line: tok.line,
            tok_idx: idx,
            is_import_spec: in_import,
        });

        // Call site: identifier (optionally followed by `<T>`) followed by `(`
        // Exclude declarations (`function foo(` or class method definitions).
        let is_decl_site = symbols.iter().any(|s| s.name_tok == idx);
        let prev_is_new = idx > 0 && tokens[idx - 1].kind == TokKind::Ident && tokens[idx - 1].text == "new";
        if !is_decl_site && !prev_is_new && !in_import {
            let next = skip_generics(tokens, idx + 1);
            if next < tokens.len() && tokens[next].kind == TokKind::LParen {
                calls.push(CallSite {
                    from: enclosing_symbol(idx, symbols),
                    callee: tok.text.clone(),
                    receiver,
                    receiver_class,
                    line: tok.line,
                    tok_idx: idx,
                });
            }
        }
    }

    (calls, uses)
}

fn is_js_keyword(s: &str) -> bool {
    matches!(
        s,
        "import"
            | "export"
            | "from"
            | "as"
            | "default"
            | "function"
            | "class"
            | "interface"
            | "type"
            | "enum"
            | "const"
            | "let"
            | "var"
            | "return"
            | "if"
            | "else"
            | "for"
            | "while"
            | "do"
            | "switch"
            | "case"
            | "break"
            | "continue"
            | "try"
            | "catch"
            | "finally"
            | "throw"
            | "new"
            | "typeof"
            | "instanceof"
            | "in"
            | "of"
            | "void"
            | "delete"
            | "async"
            | "await"
            | "yield"
            | "extends"
            | "implements"
            | "public"
            | "private"
            | "protected"
            | "readonly"
            | "static"
            | "abstract"
            | "override"
            | "declare"
            | "true"
            | "false"
            | "null"
            | "undefined"
            | "this"
            | "super"
    )
}
