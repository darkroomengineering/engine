//! Project loader and all 11 codemap query operations matching `src/codemap/types.ts`.

use super::parser::{parse_file, ParsedFile, SymbolInfo};
use crate::json::{self, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

const SOURCE_EXTS: &[&str] = &[".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"];
const SKIP_DIRS: &[&str] = &[
    "node_modules",
    ".git",
    "dist",
    "build",
    ".next",
    "out",
    "coverage",
    "target",
];

pub struct Project {
    pub root: PathBuf,
    pub root_str: String,
    pub files: Vec<ParsedFile>,
    by_rel: HashMap<String, usize>,
}

impl Project {
    pub fn load(project_dir: &str) -> Option<Self> {
        let root = fs::canonicalize(project_dir).unwrap_or_else(|_| PathBuf::from(project_dir));
        let root_str = root.to_string_lossy().to_string();
        let file_paths = discover_files(&root);
        if file_paths.is_empty() {
            return None;
        }
        let mut files = Vec::with_capacity(file_paths.len());
        let mut by_rel = HashMap::with_capacity(file_paths.len());
        for abs in file_paths {
            let Ok(src) = fs::read_to_string(&abs) else {
                continue;
            };
            let rel = to_posix_rel(&root, &abs);
            let abs_str = abs.to_string_lossy().to_string();
            let idx = files.len();
            by_rel.insert(rel.clone(), idx);
            files.push(parse_file(rel, abs_str, &src));
        }
        if files.is_empty() {
            return None;
        }
        Some(Self {
            root,
            root_str,
            files,
            by_rel,
        })
    }

    pub fn find_file(&self, file: &str) -> Option<&ParsedFile> {
        let norm = file.replace('\\', "/");
        if let Some(&idx) = self.by_rel.get(&norm) {
            return Some(&self.files[idx]);
        }
        let target = if Path::new(file).is_absolute() {
            PathBuf::from(file)
        } else {
            self.root.join(file)
        };
        let target = fs::canonicalize(&target).unwrap_or(target);
        let rel = to_posix_rel(&self.root, &target);
        self.by_rel.get(&rel).map(|&idx| &self.files[idx])
    }

    /// Resolve a relative import specifier from `from_file` to an in-project relative path.
    pub fn resolve_specifier(&self, from_rel: &str, spec: &str) -> Option<String> {
        if !spec.starts_with('.') {
            return None;
        }
        let from_dir = Path::new(from_rel).parent().unwrap_or_else(|| Path::new(""));
        let joined = normalize_rel_path(&from_dir.join(spec));

        // Exact match (e.g. "./a.ts")
        if self.by_rel.contains_key(&joined) {
            return Some(joined);
        }
        // TypeScript ESM extension remapping: "./a.js" -> "a.ts" / "a.tsx"
        if let Some(stem) = joined
            .strip_suffix(".js")
            .or_else(|| joined.strip_suffix(".mjs"))
            .or_else(|| joined.strip_suffix(".cjs"))
        {
            for ext in &[".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"] {
                let cand = format!("{stem}{ext}");
                if self.by_rel.contains_key(&cand) {
                    return Some(cand);
                }
            }
        }
        // Extensionless file: "./a" -> "a.ts" ...
        for ext in SOURCE_EXTS {
            let cand = format!("{joined}{ext}");
            if self.by_rel.contains_key(&cand) {
                return Some(cand);
            }
        }
        // Directory index: "./dir" -> "dir/index.ts" ...
        for ext in SOURCE_EXTS {
            let cand = format!("{joined}/index{ext}");
            if self.by_rel.contains_key(&cand) {
                return Some(cand);
            }
        }
        None
    }

    /// Find the first declaration matching `name` (`foo` or `Class.method`).
    fn find_decl(&self, name: &str) -> Option<(&ParsedFile, &SymbolInfo)> {
        for f in &self.files {
            for sym in &f.symbols {
                if sym.name == name {
                    return Some((f, sym));
                }
            }
        }
        None
    }

    /// Compute the local identifier name(s) that refer to `decl_sym` in `file`.
    /// Returns `None` if `file` has no binding to `decl_sym` (e.g. a different file
    /// with its own unrelated local symbol of the same name).
    fn local_names_for_symbol(
        &self,
        file: &ParsedFile,
        decl_file: &ParsedFile,
        decl_sym: &SymbolInfo,
    ) -> Option<Vec<String>> {
        // Class method: `Class.method`
        if let Some((cls, method)) = decl_sym.name.split_once('.') {
            // Check if this file defines or imports `cls` (or is the declaring file).
            if file.rel_path == decl_file.rel_path {
                return Some(vec![format!("METHOD:{cls}:{method}")]);
            }
            for imp in &file.imports {
                if self.resolve_specifier(&file.rel_path, &imp.specifier).as_deref()
                    == Some(decl_file.rel_path.as_str())
                {
                    for (imported, local) in &imp.bindings {
                        if imported == cls {
                            return Some(vec![format!("METHOD:{local}:{method}")]);
                        }
                    }
                    if let Some(def) = &imp.default_local {
                        return Some(vec![format!("METHOD:{def}:{method}")]);
                    }
                }
            }
            return None;
        }

        // Top-level symbol in the declaring file itself
        if file.rel_path == decl_file.rel_path {
            return Some(vec![decl_sym.name.clone()]);
        }

        // Another file: must import `decl_sym` from `decl_file` (directly or via namespace).
        let mut names = Vec::new();
        for imp in &file.imports {
            if self.resolve_specifier(&file.rel_path, &imp.specifier).as_deref()
                == Some(decl_file.rel_path.as_str())
            {
                for (imported, local) in &imp.bindings {
                    if imported == &decl_sym.name {
                        names.push(local.clone());
                    }
                }
                if let Some(ns) = &imp.namespace_local {
                    names.push(format!("NS:{ns}:{}", decl_sym.name));
                }
            }
        }
        if names.is_empty() {
            None
        } else {
            Some(names)
        }
    }
}

fn is_supported_source(path: &Path) -> bool {
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
    if name.ends_with(".d.ts") {
        return false;
    }
    SOURCE_EXTS.iter().any(|ext| name.ends_with(ext))
}

fn discover_files(root: &Path) -> Vec<PathBuf> {
    let tsconfig = root.join("tsconfig.json");
    if let Ok(raw) = fs::read_to_string(&tsconfig) {
        if let Ok(val) = json::parse_jsonc(&raw) {
            if let Some(files_arr) = val.get("files").and_then(Value::as_array) {
                let mut out = Vec::new();
                for item in files_arr {
                    if let Some(s) = item.as_str() {
                        let p = root.join(s);
                        if let Ok(canon) = fs::canonicalize(&p) {
                            if canon.starts_with(root) && canon.is_file() && is_supported_source(&canon) {
                                out.push(canon);
                            }
                        }
                    }
                }
                if !out.is_empty() {
                    return out;
                }
            }
        }
    }
    let mut out = Vec::new();
    walk_sources(root, &mut out);
    out.sort();
    out
}

fn walk_sources(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut sorted: Vec<_> = entries.flatten().collect();
    sorted.sort_by_key(|e| e.file_name());
    for entry in sorted {
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_dir() {
            if name_str.starts_with('.') || SKIP_DIRS.contains(&name_str.as_ref()) {
                continue;
            }
            walk_sources(&entry.path(), out);
        } else if ft.is_file() {
            if name_str.ends_with(".d.ts") {
                continue;
            }
            if SOURCE_EXTS.iter().any(|ext| name_str.ends_with(ext)) {
                out.push(entry.path());
            }
        }
    }
}

fn to_posix_rel(root: &Path, file: &Path) -> String {
    let rel = file.strip_prefix(root).unwrap_or(file);
    rel.to_string_lossy().replace('\\', "/")
}

fn normalize_rel_path(p: &Path) -> String {
    let mut parts: Vec<String> = Vec::new();
    for comp in p.components() {
        match comp {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                parts.pop();
            }
            std::path::Component::Normal(seg) => {
                parts.push(seg.to_string_lossy().to_string());
            }
            _ => {}
        }
    }
    parts.join("/")
}

fn symbol_to_json(s: &SymbolInfo) -> Value {
    let mut m = BTreeMap::new();
    m.insert("name".into(), Value::String(s.name.clone()));
    m.insert("kind".into(), Value::String(s.kind.to_string()));
    m.insert("file".into(), Value::String(s.file.clone()));
    m.insert("line".into(), Value::Number(s.line as f64));
    m.insert("exported".into(), Value::Bool(s.exported));
    if let Some(sig) = &s.signature {
        m.insert("signature".into(), Value::String(sig.clone()));
    }
    if let Some(doc) = &s.doc {
        m.insert("doc".into(), Value::String(doc.clone()));
    }
    Value::Object(m)
}

pub fn query_status(project_dir: &str) -> Value {
    let root = fs::canonicalize(project_dir).unwrap_or_else(|_| PathBuf::from(project_dir));
    let files = discover_files(&root);
    let mut m = BTreeMap::new();
    m.insert("engine".into(), Value::String("native-ts".into()));
    m.insert("available".into(), Value::Bool(!files.is_empty()));
    m.insert("project".into(), Value::String(project_dir.to_string()));
    m.insert("files".into(), Value::Number(files.len() as f64));
    m.insert("languages".into(), Value::String("ts-js".into()));
    Value::Object(m)
}

pub fn query_structure(project_dir: &str, max: usize) -> Value {
    let root = fs::canonicalize(project_dir).unwrap_or_else(|_| PathBuf::from(project_dir));
    let file_paths = discover_files(&root);
    if file_paths.is_empty() {
        return Value::Null;
    }
    let total_files = file_paths.len();
    let mut syms = Vec::new();
    for abs in file_paths {
        if syms.len() >= max {
            break;
        }
        let Ok(src) = fs::read_to_string(&abs) else {
            continue;
        };
        let rel = to_posix_rel(&root, &abs);
        let parsed = parse_file(rel, abs.to_string_lossy().to_string(), &src);
        for s in &parsed.symbols {
            syms.push(symbol_to_json(s));
            if syms.len() >= max {
                break;
            }
        }
    }
    let mut m = BTreeMap::new();
    m.insert("project".into(), Value::String(root.to_string_lossy().to_string()));
    m.insert("files".into(), Value::Number(total_files as f64));
    m.insert("symbols".into(), Value::Array(syms));
    Value::Object(m)
}

pub fn query_extract(project_dir: &str, file: &str) -> Value {
    let Ok(root) = fs::canonicalize(project_dir) else {
        return Value::Null;
    };
    let target = if Path::new(file).is_absolute() {
        PathBuf::from(file)
    } else {
        root.join(file)
    };
    let Ok(abs) = fs::canonicalize(&target) else {
        return Value::Null;
    };
    if !abs.starts_with(&root) || !abs.is_file() || !is_supported_source(&abs) {
        return Value::Null;
    }
    let Ok(src) = fs::read_to_string(&abs) else {
        return Value::Null;
    };
    let rel = to_posix_rel(&root, &abs);
    let parsed = parse_file(rel.clone(), abs.to_string_lossy().to_string(), &src);
    let mut m = BTreeMap::new();
    m.insert("file".into(), Value::String(rel));
    m.insert(
        "symbols".into(),
        Value::Array(parsed.symbols.iter().map(symbol_to_json).collect()),
    );
    Value::Object(m)
}

pub fn query_tree(project_dir: &str) -> Value {
    let root = fs::canonicalize(project_dir).unwrap_or_else(|_| PathBuf::from(project_dir));
    let file_paths = discover_files(&root);
    if file_paths.is_empty() {
        return Value::Null;
    }
    let mut files: Vec<String> = file_paths.iter().map(|p| to_posix_rel(&root, p)).collect();
    files.sort();
    let mut m = BTreeMap::new();
    m.insert("project".into(), Value::String(root.to_string_lossy().to_string()));
    m.insert(
        "files".into(),
        Value::Array(files.into_iter().map(Value::String).collect()),
    );
    Value::Object(m)
}

pub fn query_arch(project_dir: &str) -> Value {
    let Some(proj) = Project::load(project_dir) else {
        return Value::Null;
    };
    let mut mods: Vec<(String, usize, usize)> = proj
        .files
        .iter()
        .map(|f| {
            let exports = f.symbols.iter().filter(|s| s.exported).count();
            let imports = f.imports.iter().filter(|imp| !imp.is_reexport).count();
            (f.rel_path.clone(), exports, imports)
        })
        .collect();
    mods.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    let arr = mods
        .into_iter()
        .map(|(file, exports, imports)| {
            let mut m = BTreeMap::new();
            m.insert("file".into(), Value::String(file));
            m.insert("exports".into(), Value::Number(exports as f64));
            m.insert("imports".into(), Value::Number(imports as f64));
            Value::Object(m)
        })
        .collect();
    let mut m = BTreeMap::new();
    m.insert("project".into(), Value::String(proj.root_str));
    m.insert("modules".into(), Value::Array(arr));
    Value::Object(m)
}

pub fn query_imports(project_dir: &str, file: &str) -> Value {
    let Some(proj) = Project::load(project_dir) else {
        return Value::Null;
    };
    let Some(f) = proj.find_file(file) else {
        return Value::Null;
    };
    let edges = f
        .imports
        .iter()
        .map(|imp| {
            let to = proj
                .resolve_specifier(&f.rel_path, &imp.specifier)
                .unwrap_or_else(|| imp.specifier.clone());
            let mut e = BTreeMap::new();
            e.insert("from".into(), Value::String(f.rel_path.clone()));
            e.insert("to".into(), Value::String(to));
            e.insert("specifier".into(), Value::String(imp.specifier.clone()));
            Value::Object(e)
        })
        .collect();
    let mut m = BTreeMap::new();
    m.insert("file".into(), Value::String(f.rel_path.clone()));
    m.insert("imports".into(), Value::Array(edges));
    Value::Object(m)
}

pub fn query_importers(project_dir: &str, target: &str) -> Value {
    let Some(proj) = Project::load(project_dir) else {
        return Value::Null;
    };
    let target_rel = proj
        .find_file(target)
        .map(|f| f.rel_path.clone())
        .unwrap_or_else(|| target.replace('\\', "/"));

    let mut importers = Vec::new();
    for f in &proj.files {
        let mut hit = false;
        for imp in &f.imports {
            if let Some(resolved) = proj.resolve_specifier(&f.rel_path, &imp.specifier) {
                if resolved == target_rel {
                    hit = true;
                    break;
                }
            } else if imp.specifier == target || imp.specifier.ends_with(&format!("/{target}")) {
                hit = true;
                break;
            }
        }
        if hit {
            importers.push(f.rel_path.clone());
        }
    }
    importers.sort();
    let mut m = BTreeMap::new();
    m.insert("target".into(), Value::String(target.to_string()));
    m.insert(
        "importers".into(),
        Value::Array(importers.into_iter().map(Value::String).collect()),
    );
    Value::Object(m)
}

pub fn query_calls(project_dir: &str) -> Value {
    let Some(proj) = Project::load(project_dir) else {
        return Value::Null;
    };
    let mut edges = Vec::new();
    for f in &proj.files {
        for c in &f.calls {
            let mut e = BTreeMap::new();
            e.insert("from".into(), Value::String(c.from.clone()));
            e.insert("to".into(), Value::String(c.callee.clone()));
            e.insert("file".into(), Value::String(f.rel_path.clone()));
            e.insert("line".into(), Value::Number(c.line as f64));
            edges.push(Value::Object(e));
        }
    }
    let mut m = BTreeMap::new();
    m.insert("project".into(), Value::String(proj.root_str));
    m.insert("edges".into(), Value::Array(edges));
    Value::Object(m)
}

fn matches_target(
    patterns: &[String],
    name: &str,
    receiver: Option<&str>,
    receiver_class: Option<&str>,
) -> bool {
    for pat in patterns {
        if let Some(rest) = pat.strip_prefix("METHOD:") {
            if let Some((cls, method)) = rest.split_once(':') {
                if name == method && receiver_class == Some(cls) {
                    return true;
                }
                if name == method && receiver == Some("this") {
                    return true;
                }
            }
        } else if let Some(rest) = pat.strip_prefix("NS:") {
            if let Some((ns, sym)) = rest.split_once(':') {
                if name == sym && receiver == Some(ns) {
                    return true;
                }
            }
        } else if name == pat && receiver.is_none() {
            return true;
        }
    }
    false
}

pub fn query_context(project_dir: &str, name: &str) -> Value {
    let Some(proj) = Project::load(project_dir) else {
        return Value::Null;
    };
    let Some((decl_file, decl_sym)) = proj.find_decl(name) else {
        return Value::Null;
    };

    // Callees inside the declaration's body token range
    let mut callees = Vec::new();
    for c in &decl_file.calls {
        if c.tok_idx >= decl_sym.body_start && c.tok_idx < decl_sym.body_end {
            let mut r = BTreeMap::new();
            r.insert("name".into(), Value::String(c.callee.clone()));
            r.insert("file".into(), Value::String(decl_file.rel_path.clone()));
            r.insert("line".into(), Value::Number(c.line as f64));
            callees.push(Value::Object(r));
        }
    }

    // Callers across the project (respecting imports & aliases)
    let mut callers = Vec::new();
    for f in &proj.files {
        let Some(patterns) = proj.local_names_for_symbol(f, decl_file, decl_sym) else {
            continue;
        };
        for c in &f.calls {
            if matches_target(
                &patterns,
                &c.callee,
                c.receiver.as_deref(),
                c.receiver_class.as_deref(),
            ) {
                let mut r = BTreeMap::new();
                r.insert("name".into(), Value::String(c.from.clone()));
                r.insert("file".into(), Value::String(f.rel_path.clone()));
                r.insert("line".into(), Value::Number(c.line as f64));
                callers.push(Value::Object(r));
            }
        }
    }

    let mut m = BTreeMap::new();
    m.insert("name".into(), Value::String(name.to_string()));
    m.insert("file".into(), Value::String(decl_file.rel_path.clone()));
    m.insert("line".into(), Value::Number(decl_sym.line as f64));
    if let Some(sig) = &decl_sym.signature {
        m.insert("signature".into(), Value::String(sig.clone()));
    }
    if let Some(doc) = &decl_sym.doc {
        m.insert("doc".into(), Value::String(doc.clone()));
    }
    m.insert("callers".into(), Value::Array(callers));
    m.insert("callees".into(), Value::Array(callees));
    Value::Object(m)
}

pub fn query_impact(project_dir: &str, name: &str) -> Value {
    let Some(proj) = Project::load(project_dir) else {
        return Value::Null;
    };
    let simple = name.rsplit('.').next().unwrap_or(name);
    let decl = proj.find_decl(name);

    let mut refs = Vec::new();
    for f in &proj.files {
        let patterns: Vec<String> = match decl {
            Some((decl_file, decl_sym)) => match proj.local_names_for_symbol(f, decl_file, decl_sym) {
                Some(p) => p,
                None => continue,
            },
            None => vec![simple.to_string()],
        };
        for u in &f.uses {
            let matched = if u.is_import_spec {
                // Match the imported name in `import { auditedTarget as renamed }`
                decl.map(|(df, ds)| {
                    u.name == ds.name
                        && f.imports.iter().any(|imp| {
                            proj.resolve_specifier(&f.rel_path, &imp.specifier).as_deref()
                                == Some(df.rel_path.as_str())
                        })
                })
                .unwrap_or(false)
            } else {
                matches_target(
                    &patterns,
                    &u.name,
                    u.receiver.as_deref(),
                    u.receiver_class.as_deref(),
                )
            };
            if matched {
                let text = f
                    .lines
                    .get(u.line.saturating_sub(1))
                    .cloned()
                    .unwrap_or_default();
                let mut r = BTreeMap::new();
                r.insert("file".into(), Value::String(f.rel_path.clone()));
                r.insert("line".into(), Value::Number(u.line as f64));
                r.insert("text".into(), Value::String(text));
                refs.push(Value::Object(r));
            }
        }
    }

    let mut m = BTreeMap::new();
    m.insert("symbol".into(), Value::String(name.to_string()));
    m.insert("references".into(), Value::Array(refs));
    Value::Object(m)
}

fn run_git_diff_names(project_dir: &str, cached: bool) -> Vec<String> {
    let mut cmd = Command::new("git");
    cmd.arg("diff");
    if cached {
        cmd.arg("--cached");
    }
    cmd.args(["--name-only", "HEAD"]).current_dir(project_dir);
    let Ok(out) = cmd.output() else {
        return Vec::new();
    };
    if !out.status.success() {
        return Vec::new();
    }
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .collect()
}

pub fn query_change_impact(project_dir: &str) -> Value {
    let Some(proj) = Project::load(project_dir) else {
        return Value::Null;
    };
    let mut changed_set = BTreeSet::new();
    for f in run_git_diff_names(project_dir, false)
        .into_iter()
        .chain(run_git_diff_names(project_dir, true))
    {
        if SOURCE_EXTS.iter().any(|ext| f.ends_with(ext)) {
            changed_set.insert(f);
        }
    }
    let changed_files: Vec<String> = changed_set.into_iter().collect();

    let mut changed_symbols: Vec<SymbolInfo> = Vec::new();
    let mut affected = BTreeSet::new();

    for rel in &changed_files {
        if let Some(f) = proj.find_file(rel) {
            for s in &f.symbols {
                if s.exported {
                    changed_symbols.push(s.clone());
                }
            }
        }
        // Reuse already-loaded `proj` instead of reparsing per changed file.
        for f in &proj.files {
            if f.rel_path == *rel {
                continue;
            }
            if f.imports.iter().any(|imp| {
                proj.resolve_specifier(&f.rel_path, &imp.specifier).as_deref() == Some(rel.as_str())
            }) {
                affected.insert(f.rel_path.clone());
            }
        }
    }

    for sym in &changed_symbols {
        let simple = sym.name.rsplit('.').next().unwrap_or(&sym.name);
        let decl = proj.find_decl(&sym.name);
        for f in &proj.files {
            let patterns: Vec<String> = match decl {
                Some((decl_file, decl_sym)) => match proj.local_names_for_symbol(f, decl_file, decl_sym) {
                    Some(p) => p,
                    None => continue,
                },
                None => vec![simple.to_string()],
            };
            let hit = f.uses.iter().any(|u| {
                if u.is_import_spec {
                    decl.map(|(df, ds)| {
                        u.name == ds.name
                            && f.imports.iter().any(|imp| {
                                proj.resolve_specifier(&f.rel_path, &imp.specifier).as_deref()
                                    == Some(df.rel_path.as_str())
                            })
                    })
                    .unwrap_or(false)
                } else {
                    matches_target(&patterns, &u.name, u.receiver.as_deref(), u.receiver_class.as_deref())
                }
            });
            if hit {
                affected.insert(f.rel_path.clone());
            }
        }
    }

    let mut m = BTreeMap::new();
    m.insert(
        "changedFiles".into(),
        Value::Array(changed_files.into_iter().map(Value::String).collect()),
    );
    m.insert(
        "changedSymbols".into(),
        Value::Array(changed_symbols.iter().map(symbol_to_json).collect()),
    );
    m.insert(
        "affected".into(),
        Value::Array(affected.into_iter().map(Value::String).collect()),
    );
    Value::Object(m)
}
