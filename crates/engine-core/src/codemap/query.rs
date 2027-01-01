//! Project loader and all 11 codemap query operations matching `src/codemap/types.ts`.

use super::parser::{parse_file, ParsedFile, SymbolInfo};
use crate::json::{self, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::SystemTime;

const SOURCE_EXTS: &[&str] = &[".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"];
const ESM_REMAP_EXTS: &[&str] = &[".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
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
const PARALLEL_THRESHOLD: usize = 8;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct FileStamp {
    mtime: Option<SystemTime>,
    len: u64,
    #[cfg(unix)]
    ino: u64,
    #[cfg(unix)]
    ctime: i64,
    #[cfg(unix)]
    ctime_nsec: i64,
}

fn file_stamp(path: &Path) -> Option<FileStamp> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Some(FileStamp {
            mtime: meta.modified().ok(),
            len: meta.len(),
            ino: meta.ino(),
            ctime: meta.ctime(),
            ctime_nsec: meta.ctime_nsec(),
        })
    }
    #[cfg(not(unix))]
    {
        Some(FileStamp {
            mtime: meta.modified().ok(),
            len: meta.len(),
        })
    }
}

fn parse_one_file(root: &Path, abs: &Path) -> Option<ParsedFile> {
    let src = fs::read_to_string(abs).ok()?;
    let rel = to_posix_rel(root, abs);
    let abs_str = abs.to_string_lossy().to_string();
    Some(parse_file(rel, abs_str, &src))
}

fn parse_one_file_with_stamp(root: &Path, abs: &Path) -> Option<(FileStamp, Option<ParsedFile>)> {
    // Stat before reading so concurrent writes are always observed on the next check.
    let stamp = file_stamp(abs)?;
    let parsed = parse_one_file(root, abs);
    Some((stamp, parsed))
}

fn worker_count(n_items: usize) -> usize {
    if n_items <= PARALLEL_THRESHOLD {
        return 1;
    }
    std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(1)
        .min(n_items.div_ceil(4))
        .max(1)
}

fn parse_paths_parallel(root: &Path, paths: &[PathBuf]) -> Vec<ParsedFile> {
    let threads = worker_count(paths.len());
    if threads <= 1 {
        return paths
            .iter()
            .filter_map(|abs| parse_one_file(root, abs))
            .collect();
    }

    let next_idx = AtomicUsize::new(0);
    let mut slots: Vec<Option<ParsedFile>> = vec![None; paths.len()];
    let batches: Vec<Vec<(usize, ParsedFile)>> = std::thread::scope(|scope| {
        let handles: Vec<_> = (0..threads)
            .map(|_| {
                let next_idx = &next_idx;
                scope.spawn(move || {
                    let mut local = Vec::new();
                    loop {
                        let idx = next_idx.fetch_add(1, Ordering::Relaxed);
                        if idx >= paths.len() {
                            break;
                        }
                        if let Some(pf) = parse_one_file(root, &paths[idx]) {
                            local.push((idx, pf));
                        }
                    }
                    local
                })
            })
            .collect();
        handles
            .into_iter()
            .map(|h| h.join().unwrap_or_default())
            .collect()
    });

    for batch in batches {
        for (idx, pf) in batch {
            slots[idx] = Some(pf);
        }
    }
    slots.into_iter().flatten().collect()
}

fn parse_paths_with_stamps_parallel(
    root: &Path,
    paths: &[PathBuf],
) -> Vec<Option<(FileStamp, Option<ParsedFile>)>> {
    let threads = worker_count(paths.len());
    if threads <= 1 {
        return paths
            .iter()
            .map(|abs| parse_one_file_with_stamp(root, abs))
            .collect();
    }

    let next_idx = AtomicUsize::new(0);
    let mut slots: Vec<Option<(FileStamp, Option<ParsedFile>)>> = vec![None; paths.len()];
    let batches: Vec<Vec<(usize, Option<(FileStamp, Option<ParsedFile>)>)>> =
        std::thread::scope(|scope| {
            let handles: Vec<_> = (0..threads)
                .map(|_| {
                    let next_idx = &next_idx;
                    scope.spawn(move || {
                        let mut local = Vec::new();
                        loop {
                            let idx = next_idx.fetch_add(1, Ordering::Relaxed);
                            if idx >= paths.len() {
                                break;
                            }
                            local.push((idx, parse_one_file_with_stamp(root, &paths[idx])));
                        }
                        local
                    })
                })
                .collect();
            handles
                .into_iter()
                .map(|h| h.join().unwrap_or_default())
                .collect()
        });

    for batch in batches {
        for (idx, item) in batch {
            slots[idx] = item;
        }
    }
    slots
}

pub struct Project {
    pub root: PathBuf,
    pub root_str: String,
    pub files: Vec<ParsedFile>,
    by_rel: HashMap<String, usize>,
    /// Pre-resolved targets parallel to `files[fi].imports`.
    resolved_imports: Vec<Vec<Option<usize>>>,
    /// Reverse adjacency list: sorted, deduplicated file indices importing `target_idx`.
    importers_of: Vec<Vec<usize>>,
    /// Unresolved import specifiers `(file_idx, specifier)` for bare/external module matching.
    unresolved_imports: Vec<(usize, String)>,
    /// First declaration `(file_idx, sym_idx)` per symbol name.
    symbols_by_name: HashMap<String, (usize, usize)>,
}

impl Project {
    fn from_files(root: PathBuf, files: Vec<ParsedFile>) -> Self {
        let root_str = root.to_string_lossy().to_string();
        let mut proj = Self {
            root,
            root_str,
            files,
            by_rel: HashMap::new(),
            resolved_imports: Vec::new(),
            importers_of: Vec::new(),
            unresolved_imports: Vec::new(),
            symbols_by_name: HashMap::new(),
        };
        proj.rebuild_indexes();
        proj
    }

    pub fn load(project_dir: &str) -> Option<Self> {
        let root = fs::canonicalize(project_dir).unwrap_or_else(|_| PathBuf::from(project_dir));
        let file_paths = discover_files(&root);
        if file_paths.is_empty() {
            return None;
        }
        let files = parse_paths_parallel(&root, &file_paths);
        if files.is_empty() {
            return None;
        }
        Some(Self::from_files(root, files))
    }

    fn rebuild_indexes(&mut self) {
        let n = self.files.len();
        self.by_rel.clear();
        self.by_rel.reserve(n);
        for (idx, f) in self.files.iter().enumerate() {
            self.by_rel.insert(f.rel_path.clone(), idx);
        }

        self.resolved_imports.clear();
        self.resolved_imports.resize_with(n, Vec::new);
        self.importers_of.clear();
        self.importers_of.resize_with(n, Vec::new);
        self.unresolved_imports.clear();
        self.symbols_by_name.clear();

        for (fi, f) in self.files.iter().enumerate() {
            for (si, sym) in f.symbols.iter().enumerate() {
                self.symbols_by_name
                    .entry(sym.name.clone())
                    .or_insert((fi, si));
            }
            let mut res_vec = Vec::with_capacity(f.imports.len());
            for imp in &f.imports {
                let target = self.resolve_specifier_idx(&f.rel_path, &imp.specifier);
                if let Some(ti) = target {
                    let list = &mut self.importers_of[ti];
                    if list.last() != Some(&fi) {
                        list.push(fi);
                    }
                } else {
                    self.unresolved_imports.push((fi, imp.specifier.clone()));
                }
                res_vec.push(target);
            }
            self.resolved_imports[fi] = res_vec;
        }
    }

    fn find_file_idx(&self, file: &str) -> Option<usize> {
        let norm = file.replace('\\', "/");
        if let Some(&idx) = self.by_rel.get(&norm) {
            return Some(idx);
        }
        let target = if Path::new(file).is_absolute() {
            PathBuf::from(file)
        } else {
            self.root.join(file)
        };
        let target = fs::canonicalize(&target).unwrap_or(target);
        let rel = to_posix_rel(&self.root, &target);
        self.by_rel.get(&rel).copied()
    }

    pub fn find_file(&self, file: &str) -> Option<&ParsedFile> {
        self.find_file_idx(file).map(|idx| &self.files[idx])
    }

    fn resolve_specifier_idx(&self, from_rel: &str, spec: &str) -> Option<usize> {
        if !spec.starts_with('.') {
            return None;
        }
        let from_dir = Path::new(from_rel).parent().unwrap_or_else(|| Path::new(""));
        let joined = normalize_rel_path_within_root(&from_dir.join(spec))?;

        // Exact match (e.g. "./a.ts")
        if let Some(&idx) = self.by_rel.get(&joined) {
            return Some(idx);
        }
        // TypeScript ESM extension remapping: "./a.js" -> "a.ts" / "a.tsx"
        if let Some(stem) = joined
            .strip_suffix(".js")
            .or_else(|| joined.strip_suffix(".mjs"))
            .or_else(|| joined.strip_suffix(".cjs"))
        {
            for ext in ESM_REMAP_EXTS {
                let cand = format!("{stem}{ext}");
                if let Some(&idx) = self.by_rel.get(&cand) {
                    return Some(idx);
                }
            }
        }
        // Extensionless file: "./a" -> "a.ts" ...
        for ext in SOURCE_EXTS {
            let cand = format!("{joined}{ext}");
            if let Some(&idx) = self.by_rel.get(&cand) {
                return Some(idx);
            }
        }
        // Directory index: "./dir" -> "dir/index.ts" ...
        for ext in SOURCE_EXTS {
            let cand = format!("{joined}/index{ext}");
            if let Some(&idx) = self.by_rel.get(&cand) {
                return Some(idx);
            }
        }
        None
    }

    /// Resolve a relative import specifier from `from_file` to an in-project relative path.
    pub fn resolve_specifier(&self, from_rel: &str, spec: &str) -> Option<String> {
        self.resolve_specifier_idx(from_rel, spec)
            .map(|idx| self.files[idx].rel_path.clone())
    }

    /// Find the first declaration matching `name` (`foo` or `Class.method`).
    fn find_decl_idx(&self, name: &str) -> Option<(usize, usize)> {
        self.symbols_by_name.get(name).copied()
    }

    /// Sorted, deduplicated candidate file indices `[decl_file_idx] ∪ importers_of[decl_file_idx]`.
    fn candidate_files_for_decl(&self, decl_file_idx: usize) -> Vec<usize> {
        let importers = &self.importers_of[decl_file_idx];
        let mut out = Vec::with_capacity(importers.len() + 1);
        let mut inserted = false;
        for &fi in importers {
            if !inserted && fi >= decl_file_idx {
                out.push(decl_file_idx);
                inserted = true;
                if fi == decl_file_idx {
                    continue;
                }
            }
            out.push(fi);
        }
        if !inserted {
            out.push(decl_file_idx);
        }
        out
    }

    /// Compute the local identifier name(s) that refer to `decl_sym` in `files[file_idx]`.
    /// Returns `None` if the file has no binding to `decl_sym`.
    fn local_names_for_symbol(
        &self,
        file_idx: usize,
        decl_file_idx: usize,
        decl_sym: &SymbolInfo,
    ) -> Option<Vec<String>> {
        let file = &self.files[file_idx];
        let resolved = &self.resolved_imports[file_idx];

        // Class method: `Class.method`
        if let Some((cls, method)) = decl_sym.name.split_once('.') {
            if file_idx == decl_file_idx {
                return Some(vec![format!("METHOD:{cls}:{method}")]);
            }
            for (imp, &target) in file.imports.iter().zip(resolved.iter()) {
                if target == Some(decl_file_idx) {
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
        if file_idx == decl_file_idx {
            return Some(vec![decl_sym.name.clone()]);
        }

        // Another file: must import `decl_sym` from `decl_file` (directly or via namespace).
        let mut names = Vec::new();
        for (imp, &target) in file.imports.iter().zip(resolved.iter()) {
            if target == Some(decl_file_idx) {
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

struct CachedProject {
    project: Project,
    stamps: HashMap<PathBuf, FileStamp>,
    discovered: Vec<PathBuf>,
}

/// Session-scoped incremental cache of parsed projects validated by discovered
/// file lists and per-file filesystem metadata stamps.
#[derive(Default)]
pub struct ProjectCache {
    projects: HashMap<PathBuf, CachedProject>,
}

impl ProjectCache {
    pub fn new() -> Self {
        Self {
            projects: HashMap::new(),
        }
    }

    pub fn get_or_update(&mut self, project_dir: &str) -> Option<&Project> {
        let root = fs::canonicalize(project_dir).unwrap_or_else(|_| PathBuf::from(project_dir));
        let file_paths = discover_files(&root);
        if file_paths.is_empty() {
            self.projects.remove(&root);
            return None;
        }

        if self.projects.contains_key(&root) {
            let needs_remove = {
                let cached = self.projects.get_mut(&root)?;
                !Self::refresh_cached(&root, cached, file_paths)
            };
            if needs_remove {
                self.projects.remove(&root);
                return None;
            }
            return self.projects.get(&root).map(|c| &c.project);
        }

        let results = parse_paths_with_stamps_parallel(&root, &file_paths);
        let mut files = Vec::with_capacity(file_paths.len());
        let mut stamps = HashMap::with_capacity(file_paths.len());
        for (abs, item) in file_paths.iter().zip(results) {
            if let Some((stamp, parsed)) = item {
                stamps.insert(abs.clone(), stamp);
                if let Some(pf) = parsed {
                    files.push(pf);
                }
            }
        }
        if files.is_empty() {
            return None;
        }
        let project = Project::from_files(root.clone(), files);
        self.projects.insert(
            root.clone(),
            CachedProject {
                project,
                stamps,
                discovered: file_paths,
            },
        );
        self.projects.get(&root).map(|c| &c.project)
    }

    /// Return the cached project (revalidated) only if `project_dir` is already
    /// in the cache; returns `None` on cache miss so callers like `structure`
    /// can stay on their bounded early-stop path without loading every file.
    pub fn get_if_cached(&mut self, project_dir: &str) -> Option<(&Project, usize)> {
        let root = fs::canonicalize(project_dir).unwrap_or_else(|_| PathBuf::from(project_dir));
        if !self.projects.contains_key(&root) {
            return None;
        }
        let file_paths = discover_files(&root);
        if file_paths.is_empty() {
            self.projects.remove(&root);
            return None;
        }
        let ok = {
            let cached = self.projects.get_mut(&root)?;
            Self::refresh_cached(&root, cached, file_paths)
        };
        if !ok {
            self.projects.remove(&root);
            return None;
        }
        self.projects
            .get(&root)
            .map(|c| (&c.project, c.discovered.len()))
    }

    fn refresh_cached(root: &Path, cached: &mut CachedProject, file_paths: Vec<PathBuf>) -> bool {
        let mut to_parse_indices: Vec<usize> = Vec::new();
        let mut to_parse_paths: Vec<PathBuf> = Vec::new();

        for (i, abs) in file_paths.iter().enumerate() {
            let cur_stamp = file_stamp(abs);
            let unchanged = match (cur_stamp, cached.stamps.get(abs)) {
                (Some(cur), Some(&prev)) => cur == prev,
                _ => false,
            };
            if !unchanged {
                to_parse_indices.push(i);
                to_parse_paths.push(abs.clone());
            }
        }

        if to_parse_indices.is_empty() && file_paths == cached.discovered {
            return true;
        }

        let reparsed = parse_paths_with_stamps_parallel(root, &to_parse_paths);
        let mut reparsed_map: HashMap<usize, Option<(FileStamp, Option<ParsedFile>)>> =
            HashMap::with_capacity(to_parse_indices.len());
        for (idx, item) in to_parse_indices.into_iter().zip(reparsed) {
            reparsed_map.insert(idx, item);
        }

        // Reuse unchanged ParsedFiles by moving them out of the old vector.
        let mut prev_files: HashMap<String, ParsedFile> = cached
            .project
            .files
            .drain(..)
            .map(|pf| (pf.abs_path.clone(), pf))
            .collect();

        let mut new_files = Vec::with_capacity(file_paths.len());
        let mut new_stamps = HashMap::with_capacity(file_paths.len());

        for (i, abs) in file_paths.iter().enumerate() {
            if let Some(item) = reparsed_map.remove(&i) {
                if let Some((stamp, parsed)) = item {
                    new_stamps.insert(abs.clone(), stamp);
                    if let Some(pf) = parsed {
                        new_files.push(pf);
                    }
                }
            } else {
                if let Some(&old_stamp) = cached.stamps.get(abs) {
                    new_stamps.insert(abs.clone(), old_stamp);
                }
                let abs_key = abs.to_string_lossy();
                if let Some(pf) = prev_files.remove(abs_key.as_ref()) {
                    new_files.push(pf);
                }
            }
        }

        if new_files.is_empty() {
            return false;
        }

        cached.project.files = new_files;
        cached.project.rebuild_indexes();
        cached.stamps = new_stamps;
        cached.discovered = file_paths;
        true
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

fn normalize_rel_path_within_root(p: &Path) -> Option<String> {
    let mut parts: Vec<String> = Vec::new();
    for comp in p.components() {
        match comp {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                parts.pop()?;
            }
            std::path::Component::Normal(seg) => {
                parts.push(seg.to_string_lossy().to_string());
            }
            _ => return None,
        }
    }
    Some(parts.join("/"))
}

fn has_skipped_dir_component(rel: &str) -> bool {
    let mut parts = rel.split('/').peekable();
    while let Some(seg) = parts.next() {
        // Only check directory segments (not the final file name).
        if parts.peek().is_some()
            && (seg.starts_with('.') || SKIP_DIRS.contains(&seg))
        {
            return true;
        }
    }
    false
}

/// Probe filesystem metadata for a single relative specifier without walking the repo.
/// Mirrors `Project::resolve_specifier` probing order and enforces the project root boundary.
fn resolve_specifier_on_disk(root: &Path, from_rel: &str, spec: &str) -> Option<String> {
    if !spec.starts_with('.') {
        return None;
    }
    let from_dir = Path::new(from_rel).parent().unwrap_or_else(|| Path::new(""));
    let joined = normalize_rel_path_within_root(&from_dir.join(spec))?;

    let probe = |cand: &str| -> Option<String> {
        if cand.is_empty() || has_skipped_dir_component(cand) {
            return None;
        }
        let path = root.join(cand);
        if !path.metadata().ok().is_some_and(|m| m.is_file()) {
            return None;
        }
        let canon = fs::canonicalize(&path).ok()?;
        if !canon.starts_with(root) || !canon.is_file() || !is_supported_source(&canon) {
            return None;
        }
        let rel = to_posix_rel(root, &canon);
        if has_skipped_dir_component(&rel) {
            return None;
        }
        Some(rel)
    };

    // Exact match (e.g. "./a.ts")
    if let Some(hit) = probe(&joined) {
        return Some(hit);
    }
    // TypeScript ESM extension remapping: "./a.js" -> "a.ts" / "a.tsx"
    if let Some(stem) = joined
        .strip_suffix(".js")
        .or_else(|| joined.strip_suffix(".mjs"))
        .or_else(|| joined.strip_suffix(".cjs"))
    {
        for ext in ESM_REMAP_EXTS {
            let cand = format!("{stem}{ext}");
            if let Some(hit) = probe(&cand) {
                return Some(hit);
            }
        }
    }
    // Extensionless file: "./a" -> "a.ts" ...
    for ext in SOURCE_EXTS {
        let cand = format!("{joined}{ext}");
        if let Some(hit) = probe(&cand) {
            return Some(hit);
        }
    }
    // Directory index: "./dir" -> "dir/index.ts" ...
    for ext in SOURCE_EXTS {
        let cand = format!("{joined}/index{ext}");
        if let Some(hit) = probe(&cand) {
            return Some(hit);
        }
    }
    None
}

fn read_trimmed_lines(abs_path: &str) -> Vec<String> {
    fs::read_to_string(abs_path)
        .map(|s| s.lines().map(|l| l.trim().to_string()).collect())
        .unwrap_or_default()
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

pub fn query_structure_on(proj: &Project, total_files: usize, max: usize) -> Value {
    let mut syms = Vec::new();
    for f in &proj.files {
        if syms.len() >= max {
            break;
        }
        for s in &f.symbols {
            syms.push(symbol_to_json(s));
            if syms.len() >= max {
                break;
            }
        }
    }
    let mut m = BTreeMap::new();
    m.insert("project".into(), Value::String(proj.root_str.clone()));
    m.insert("files".into(), Value::Number(total_files as f64));
    m.insert("symbols".into(), Value::Array(syms));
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

pub fn query_arch_on(proj: &Project) -> Value {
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
    m.insert("project".into(), Value::String(proj.root_str.clone()));
    m.insert("modules".into(), Value::Array(arr));
    Value::Object(m)
}

pub fn query_arch(project_dir: &str) -> Value {
    let Some(proj) = Project::load(project_dir) else {
        return Value::Null;
    };
    query_arch_on(&proj)
}

pub fn query_imports(project_dir: &str, file: &str) -> Value {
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
    let edges = parsed
        .imports
        .iter()
        .map(|imp| {
            let to = resolve_specifier_on_disk(&root, &rel, &imp.specifier)
                .unwrap_or_else(|| imp.specifier.clone());
            let mut e = BTreeMap::new();
            e.insert("from".into(), Value::String(rel.clone()));
            e.insert("to".into(), Value::String(to));
            e.insert("specifier".into(), Value::String(imp.specifier.clone()));
            Value::Object(e)
        })
        .collect();
    let mut m = BTreeMap::new();
    m.insert("file".into(), Value::String(rel));
    m.insert("imports".into(), Value::Array(edges));
    Value::Object(m)
}

pub fn query_importers_on(proj: &Project, target: &str) -> Value {
    let mut importers_set = BTreeSet::new();
    if let Some(target_idx) = proj.find_file_idx(target) {
        for &fi in &proj.importers_of[target_idx] {
            importers_set.insert(proj.files[fi].rel_path.clone());
        }
    }
    let suffix = format!("/{target}");
    for (fi, spec) in &proj.unresolved_imports {
        if spec == target || spec.ends_with(&suffix) {
            importers_set.insert(proj.files[*fi].rel_path.clone());
        }
    }
    let mut m = BTreeMap::new();
    m.insert("target".into(), Value::String(target.to_string()));
    m.insert(
        "importers".into(),
        Value::Array(importers_set.into_iter().map(Value::String).collect()),
    );
    Value::Object(m)
}

pub fn query_importers(project_dir: &str, target: &str) -> Value {
    let Some(proj) = Project::load(project_dir) else {
        return Value::Null;
    };
    query_importers_on(&proj, target)
}

pub fn query_calls_on(proj: &Project) -> Value {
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
    m.insert("project".into(), Value::String(proj.root_str.clone()));
    m.insert("edges".into(), Value::Array(edges));
    Value::Object(m)
}

pub fn query_calls(project_dir: &str) -> Value {
    let Some(proj) = Project::load(project_dir) else {
        return Value::Null;
    };
    query_calls_on(&proj)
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

pub fn query_context_on(proj: &Project, name: &str) -> Value {
    let Some((decl_file_idx, decl_sym_idx)) = proj.find_decl_idx(name) else {
        return Value::Null;
    };
    let decl_file = &proj.files[decl_file_idx];
    let decl_sym = &decl_file.symbols[decl_sym_idx];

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

    // Callers across `[decl_file] ∪ importers_of[decl_file]` (respecting imports & aliases)
    let mut callers = Vec::new();
    for fi in proj.candidate_files_for_decl(decl_file_idx) {
        let Some(patterns) = proj.local_names_for_symbol(fi, decl_file_idx, decl_sym) else {
            continue;
        };
        let f = &proj.files[fi];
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

pub fn query_context(project_dir: &str, name: &str) -> Value {
    let Some(proj) = Project::load(project_dir) else {
        return Value::Null;
    };
    query_context_on(&proj, name)
}

pub fn query_impact_on(proj: &Project, name: &str) -> Value {
    let simple = name.rsplit('.').next().unwrap_or(name);
    let decl = proj.find_decl_idx(name);
    let candidates: Vec<usize> = match decl {
        Some((decl_file_idx, _)) => proj.candidate_files_for_decl(decl_file_idx),
        None => (0..proj.files.len()).collect(),
    };

    let mut refs = Vec::new();
    for fi in candidates {
        let f = &proj.files[fi];
        let (patterns, decl_name, file_imports_decl): (Vec<String>, Option<&str>, bool) =
            match decl {
                Some((decl_file_idx, decl_sym_idx)) => {
                    let decl_sym = &proj.files[decl_file_idx].symbols[decl_sym_idx];
                    let Some(p) = proj.local_names_for_symbol(fi, decl_file_idx, decl_sym) else {
                        continue;
                    };
                    let imports_decl = proj.resolved_imports[fi].contains(&Some(decl_file_idx));
                    (p, Some(decl_sym.name.as_str()), imports_decl)
                }
                None => (vec![simple.to_string()], None, false),
            };

        let mut file_lines: Option<Vec<String>> = None;
        for u in &f.uses {
            let matched = if u.is_import_spec {
                file_imports_decl && decl_name == Some(u.name.as_str())
            } else {
                matches_target(
                    &patterns,
                    &u.name,
                    u.receiver.as_deref(),
                    u.receiver_class.as_deref(),
                )
            };
            if matched {
                let lines = file_lines.get_or_insert_with(|| read_trimmed_lines(&f.abs_path));
                let text = lines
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

pub fn query_impact(project_dir: &str, name: &str) -> Value {
    let Some(proj) = Project::load(project_dir) else {
        return Value::Null;
    };
    query_impact_on(&proj, name)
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

pub fn query_change_impact_on(proj: &Project, project_dir: &str) -> Value {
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
        if let Some(fi) = proj.find_file_idx(rel) {
            let f = &proj.files[fi];
            for s in &f.symbols {
                if s.exported {
                    changed_symbols.push(s.clone());
                }
            }
            for &imp_fi in &proj.importers_of[fi] {
                if imp_fi != fi {
                    affected.insert(proj.files[imp_fi].rel_path.clone());
                }
            }
        }
    }

    for sym in &changed_symbols {
        let simple = sym.name.rsplit('.').next().unwrap_or(&sym.name);
        let decl = proj.find_decl_idx(&sym.name);
        let candidates: Vec<usize> = match decl {
            Some((decl_file_idx, _)) => proj.candidate_files_for_decl(decl_file_idx),
            None => (0..proj.files.len()).collect(),
        };
        for fi in candidates {
            let f = &proj.files[fi];
            if affected.contains(&f.rel_path) {
                continue;
            }
            let (patterns, decl_name, file_imports_decl): (Vec<String>, Option<&str>, bool) =
                match decl {
                    Some((decl_file_idx, decl_sym_idx)) => {
                        let decl_sym = &proj.files[decl_file_idx].symbols[decl_sym_idx];
                        let Some(p) = proj.local_names_for_symbol(fi, decl_file_idx, decl_sym)
                        else {
                            continue;
                        };
                        let imports_decl =
                            proj.resolved_imports[fi].contains(&Some(decl_file_idx));
                        (p, Some(decl_sym.name.as_str()), imports_decl)
                    }
                    None => (vec![simple.to_string()], None, false),
                };
            let hit = f.uses.iter().any(|u| {
                if u.is_import_spec {
                    file_imports_decl && decl_name == Some(u.name.as_str())
                } else {
                    matches_target(
                        &patterns,
                        &u.name,
                        u.receiver.as_deref(),
                        u.receiver_class.as_deref(),
                    )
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

pub fn query_change_impact(project_dir: &str) -> Value {
    let Some(proj) = Project::load(project_dir) else {
        return Value::Null;
    };
    query_change_impact_on(&proj, project_dir)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicU64;
    use std::time::UNIX_EPOCH;

    fn make_temp_dir(label: &str) -> PathBuf {
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let base = std::env::temp_dir();
        let pid = std::process::id();
        for _ in 0..1000 {
            let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            let dir = base.join(format!("codemap-qtest-{label}-{pid}-{nanos}-{seq}"));
            match fs::create_dir(&dir) {
                Ok(()) => return dir,
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(e) => panic!("create temp dir: {e}"),
            }
        }
        panic!("could not allocate temp dir");
    }

    #[test]
    fn query_imports_single_file_matches_project_resolution_and_enforces_boundary() {
        let outer = make_temp_dir("imports-boundary");
        let proj = outer.join("proj");
        fs::create_dir_all(proj.join("sub")).unwrap();
        fs::create_dir_all(proj.join("dir")).unwrap();
        fs::create_dir_all(proj.join("node_modules/fake")).unwrap();
        // Sibling outside project root — must never resolve via `../outside`
        fs::write(outer.join("outside.ts"), "export const x = 1;\n").unwrap();
        fs::write(proj.join("a.ts"), "export const a = 1;\n").unwrap();
        fs::write(proj.join("b.tsx"), "export const b = 2;\n").unwrap();
        fs::write(proj.join("dir/index.ts"), "export const d = 3;\n").unwrap();
        fs::write(proj.join("node_modules/fake/index.ts"), "export const n = 4;\n").unwrap();
        fs::write(
            proj.join("sub/entry.ts"),
            r#"
import { a } from "../a.ts";
import { b } from "../b.js";
import { d } from "../dir";
import { n } from "../node_modules/fake";
import { x } from "../../outside";
import fs from "node:fs";
"#,
        )
        .unwrap();

        let proj_str = proj.to_string_lossy().to_string();
        let res = query_imports(&proj_str, "sub/entry.ts");
        let loaded = Project::load(&proj_str).unwrap();
        let edges = res.get("imports").and_then(Value::as_array).unwrap();
        let got: Vec<(&str, &str)> = edges
            .iter()
            .map(|e| {
                (
                    e.get("specifier").and_then(Value::as_str).unwrap(),
                    e.get("to").and_then(Value::as_str).unwrap(),
                )
            })
            .collect();
        assert_eq!(
            got,
            vec![
                ("../a.ts", "a.ts"),
                ("../b.js", "b.tsx"),
                ("../dir", "dir/index.ts"),
                ("../node_modules/fake", "../node_modules/fake"),
                ("../../outside", "../../outside"),
                ("node:fs", "node:fs"),
            ]
        );
        // Verify exact parity with Project::resolve_specifier
        let entry = loaded.find_file("sub/entry.ts").unwrap();
        for (imp, (_, to)) in entry.imports.iter().zip(got.iter()) {
            let expected = loaded
                .resolve_specifier(&entry.rel_path, &imp.specifier)
                .unwrap_or_else(|| imp.specifier.clone());
            assert_eq!(expected.as_str(), *to);
        }

        // Missing file and missing project fail closed to Null
        assert!(matches!(query_imports(&proj_str, "missing.ts"), Value::Null));
        assert!(matches!(
            query_imports(&outer.join("no-such-dir").to_string_lossy(), "a.ts"),
            Value::Null
        ));

        let _ = fs::remove_dir_all(&outer);
    }

    #[test]
    fn indexed_queries_parallel_load_and_invalid_utf8_parity() {
        let dir = make_temp_dir("parallel-idx");
        // Create 16 files (> PARALLEL_THRESHOLD) plus an invalid UTF-8 file
        fs::write(
            dir.join("a.ts"),
            "export function alpha() { return helper(); }\nfunction helper() { return 1; }\nexport class Box<T> { use(v: T) { return v; } }\n",
        )
        .unwrap();
        fs::write(
            dir.join("b.ts"),
            "import { alpha as renamed, Box } from './a';\nimport pkg from 'some-pkg';\nconst box = new Box<string>();\nexport function run() { return renamed() + box.use(pkg); }\n",
        )
        .unwrap();
        fs::write(
            dir.join("c.ts"),
            "import * as modA from './a';\nexport function viaNs() { return modA.alpha(); }\n",
        )
        .unwrap();
        for i in 0..14 {
            fs::write(
                dir.join(format!("extra_{i:02}.ts")),
                format!("export function extra{i}() {{ return {i}; }}\n"),
            )
            .unwrap();
        }
        // Invalid UTF-8 binary file with .js extension must be skipped gracefully
        fs::write(dir.join("binary.js"), [0xff, 0xfe, 0x00, 0x80]).unwrap();

        let dir_str = dir.to_string_lossy().to_string();
        let proj = Project::load(&dir_str).unwrap();
        // Deterministic sorted order
        let rels: Vec<&str> = proj.files.iter().map(|f| f.rel_path.as_str()).collect();
        let mut sorted = rels.clone();
        sorted.sort();
        assert_eq!(rels, sorted);
        assert!(!rels.contains(&"binary.js"));

        // Importers for in-project file and bare package
        let imp_a = query_importers_on(&proj, "a.ts");
        let importers: Vec<&str> = imp_a
            .get("importers")
            .and_then(Value::as_array)
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert_eq!(importers, vec!["b.ts", "c.ts"]);

        let imp_pkg = query_importers_on(&proj, "some-pkg");
        let pkg_importers: Vec<&str> = imp_pkg
            .get("importers")
            .and_then(Value::as_array)
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert_eq!(pkg_importers, vec!["b.ts"]);

        // Context for alpha: callers in b.ts (renamed) and c.ts (namespace)
        let ctx = query_context_on(&proj, "alpha");
        let callers: Vec<&str> = ctx
            .get("callers")
            .and_then(Value::as_array)
            .unwrap()
            .iter()
            .filter_map(|v| v.get("file").and_then(Value::as_str))
            .collect();
        assert_eq!(callers, vec!["b.ts", "c.ts"]);

        // Impact for Box.use loads trimmed source line lazily
        let impact = query_impact_on(&proj, "Box.use");
        let refs = impact.get("references").and_then(Value::as_array).unwrap();
        assert!(refs.iter().any(|r| {
            r.get("file").and_then(Value::as_str) == Some("b.ts")
                && r.get("line").and_then(Value::as_i64) == Some(4)
                && r.get("text")
                    .and_then(Value::as_str)
                    .is_some_and(|t| t.contains("box.use(pkg)"))
        }));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn project_cache_invalidates_on_edit_add_delete_and_binary() {
        let dir = make_temp_dir("cache-inv");
        let dir_str = dir.to_string_lossy().to_string();
        fs::write(dir.join("a.ts"), "export function foo() { return 1; }\n").unwrap();
        fs::write(
            dir.join("b.ts"),
            "import { foo } from './a';\nexport function useFoo() { return foo(); }\n",
        )
        .unwrap();

        let mut cache = ProjectCache::new();
        // Initial load
        let p1 = cache.get_or_update(&dir_str).unwrap();
        assert!(p1.find_decl_idx("foo").is_some());
        assert_eq!(p1.files.len(), 2);

        // Unchanged second call hits cache cleanly
        let p2 = cache.get_or_update(&dir_str).unwrap();
        assert_eq!(p2.files.len(), 2);

        // Edit a.ts: rename foo -> fooRenamed (changes len & mtime/ctime)
        fs::write(
            dir.join("a.ts"),
            "export function fooRenamed() { return 42; }\n",
        )
        .unwrap();
        let p3 = cache.get_or_update(&dir_str).unwrap();
        assert!(p3.find_decl_idx("foo").is_none());
        assert!(p3.find_decl_idx("fooRenamed").is_some());

        // Add c.ts importing a.ts
        fs::write(
            dir.join("c.ts"),
            "import { fooRenamed } from './a';\nexport function runC() { return fooRenamed(); }\n",
        )
        .unwrap();
        let p4 = cache.get_or_update(&dir_str).unwrap();
        let imp = query_importers_on(p4, "a.ts");
        let importers: Vec<&str> = imp
            .get("importers")
            .and_then(Value::as_array)
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert_eq!(importers, vec!["b.ts", "c.ts"]);

        // Delete c.ts
        fs::remove_file(dir.join("c.ts")).unwrap();
        let p5 = cache.get_or_update(&dir_str).unwrap();
        let imp2 = query_importers_on(p5, "a.ts");
        let importers2: Vec<&str> = imp2
            .get("importers")
            .and_then(Value::as_array)
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert_eq!(importers2, vec!["b.ts"]);

        // Add invalid UTF-8 file: skipped cleanly without breaking cache
        fs::write(dir.join("corrupt.js"), [0xff, 0xfe, 0xfd]).unwrap();
        let p6 = cache.get_or_update(&dir_str).unwrap();
        assert_eq!(p6.files.len(), 2);

        // Remove all source files -> returns None and clears cache
        fs::remove_file(dir.join("a.ts")).unwrap();
        fs::remove_file(dir.join("b.ts")).unwrap();
        fs::remove_file(dir.join("corrupt.js")).unwrap();
        assert!(cache.get_or_update(&dir_str).is_none());

        let _ = fs::remove_dir_all(&dir);
    }
}
