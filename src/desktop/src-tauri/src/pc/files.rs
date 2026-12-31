use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::journal::{Journal, Record};
use super::{action, number, paths, text, Outcome, Params};

const DEFAULT_READ: usize = 64 * 1024;
const MAX_READ: usize = 512 * 1024;
const MAX_WRITE: usize = 1024 * 1024;
const MAX_BACKUP: u64 = 8 * 1024 * 1024;
const MAX_HASH: u64 = 64 * 1024 * 1024;
const MAX_LIST: usize = 200;
const MAX_SEARCH_HITS: usize = 50;
const MAX_VISITED: usize = 30_000;
const MAX_DEPTH: usize = 8;
const MAX_GREP_FILE: u64 = 1024 * 1024;
const MAX_COPY_ENTRIES: usize = 5000;
const SEARCH_BUDGET: std::time::Duration = std::time::Duration::from_secs(10);
const SKIP_DIRS: [&str; 4] = ["node_modules", ".git", "target", ".cache"];

static DIR: Mutex<Option<PathBuf>> = Mutex::new(None);

pub fn attach(dir: PathBuf) {
    *DIR.lock().unwrap_or_else(|e| e.into_inner()) = Some(dir);
}

pub trait Trash: Send + Sync {
    fn delete(&self, path: &Path) -> Result<(), String>;
    fn restore(&self, path: &Path) -> Result<(), String>;
}

pub struct SystemTrash;

impl Trash for SystemTrash {
    fn delete(&self, path: &Path) -> Result<(), String> {
        trash::delete(path).map_err(|e| format!("could not move it to the Trash: {e}"))
    }

    fn restore(&self, path: &Path) -> Result<(), String> {
        let items =
            trash::os_limited::list().map_err(|e| format!("could not read the Trash: {e}"))?;
        let item = items
            .into_iter()
            .filter(|item| item.original_path() == path)
            .max_by_key(|item| item.time_deleted)
            .ok_or("it is no longer in the Trash")?;
        trash::os_limited::restore_all([item])
            .map_err(|e| format!("could not restore it from the Trash: {e}"))
    }
}

pub struct Ctx<'a> {
    pub journal: Journal,
    pub trash: &'a dyn Trash,
    pub home: Option<PathBuf>,
    pub protected: &'a dyn Fn(&Path) -> Option<String>,
    pub risk: Option<&'a str>,
}

pub fn run(params: &Params, risk: Option<&str>) -> Outcome {
    let dir = DIR
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
        .unwrap_or_else(|| std::env::temp_dir().join("jarvis-control"));
    let ctx = Ctx {
        journal: Journal::new(dir),
        trash: &SystemTrash,
        home: paths::home(),
        protected: &paths::protected_reason,
        risk,
    };
    run_with(&ctx, params)
}

pub fn run_with(ctx: &Ctx<'_>, params: &Params) -> Outcome {
    let act = match action(
        params,
        &[
            "list", "stat", "read", "search", "write", "mkdir", "move", "copy", "delete", "undo",
            "history",
        ],
    ) {
        Ok(a) => a,
        Err(e) => return Outcome::fail(e),
    };
    let result = match act.as_str() {
        "list" => path_of(ctx, params, "path").and_then(|p| list(ctx, &p, params)),
        "stat" => path_of(ctx, params, "path").and_then(|p| stat(&p)),
        "read" => path_of(ctx, params, "path").and_then(|p| read(&p, params)),
        "search" => path_of(ctx, params, "path").and_then(|p| search(ctx, &p, params)),
        "write" => path_of(ctx, params, "path").and_then(|p| write(ctx, &p, params)),
        "mkdir" => path_of(ctx, params, "path").and_then(|p| mkdir(ctx, &p)),
        "move" => two_paths(ctx, params).and_then(|(a, b)| move_to(ctx, &a, &b)),
        "copy" => two_paths(ctx, params).and_then(|(a, b)| copy_to(ctx, &a, &b)),
        "delete" => path_of(ctx, params, "path").and_then(|p| delete(ctx, &p)),
        "undo" => undo(ctx, params),
        _ => history(ctx, params),
    };
    result.into()
}

fn path_of(ctx: &Ctx<'_>, params: &Params, key: &str) -> Result<PathBuf, String> {
    let raw = text(params, key).ok_or_else(|| format!("{key} is required"))?;
    let path = paths::expand_with(&raw, ctx.home.as_deref())?;
    if let Some(reason) = (ctx.protected)(&path) {
        if ctx.risk != Some("R3") {
            return Err(format!(
                "{} is protected ({reason}); it needs the owner's approval at the highest risk level",
                path.display()
            ));
        }
    }
    Ok(path)
}

fn two_paths(ctx: &Ctx<'_>, params: &Params) -> Result<(PathBuf, PathBuf), String> {
    Ok((path_of(ctx, params, "path")?, path_of(ctx, params, "to")?))
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn epoch(time: std::io::Result<SystemTime>) -> Option<u64> {
    time.ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
}

fn kind(meta: &fs::Metadata) -> &'static str {
    let t = meta.file_type();
    if t.is_symlink() {
        "symlink"
    } else if t.is_dir() {
        "dir"
    } else if t.is_file() {
        "file"
    } else {
        "other"
    }
}

fn entry(path: &Path) -> Option<Value> {
    let meta = fs::symlink_metadata(path).ok()?;
    Some(json!({
        "name": path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(),
        "kind": kind(&meta),
        "size": meta.len(),
        "modified": epoch(meta.modified()),
    }))
}

fn list(ctx: &Ctx<'_>, path: &Path, params: &Params) -> Result<Value, String> {
    let limit = number(params, "limit")
        .map(|n| (n as usize).clamp(1, MAX_LIST))
        .unwrap_or(MAX_LIST);
    let mut names: Vec<PathBuf> = fs::read_dir(path)
        .map_err(|e| format!("could not list {}: {e}", path.display()))?
        .flatten()
        .map(|e| e.path())
        .filter(|p| (ctx.protected)(p).is_none() || ctx.risk == Some("R3"))
        .collect();
    names.sort();
    let total = names.len();
    let items: Vec<Value> = names.iter().take(limit).filter_map(|p| entry(p)).collect();
    Ok(
        json!({"path": path.display().to_string(), "total": total, "entries": items, "untrusted": true}),
    )
}

fn stat(path: &Path) -> Result<Value, String> {
    let meta = fs::symlink_metadata(path).map_err(|e| format!("{}: {e}", path.display()))?;
    Ok(json!({
        "path": path.display().to_string(),
        "kind": kind(&meta),
        "size": meta.len(),
        "modified": epoch(meta.modified()),
        "readonly": meta.permissions().readonly(),
    }))
}

fn read(path: &Path, params: &Params) -> Result<Value, String> {
    let cap = number(params, "maxBytes")
        .map(|n| (n as usize).clamp(1, MAX_READ))
        .unwrap_or(DEFAULT_READ);
    let offset = number(params, "offset")
        .map(|n| n.max(0.0) as u64)
        .unwrap_or(0);
    let meta = fs::metadata(path).map_err(|e| format!("{}: {e}", path.display()))?;
    if !meta.is_file() {
        return Err(format!("{} is not a regular file", path.display()));
    }
    let mut file = fs::File::open(path).map_err(|e| format!("{}: {e}", path.display()))?;
    if offset > 0 {
        use std::io::Seek;
        file.seek(std::io::SeekFrom::Start(offset))
            .map_err(|e| e.to_string())?;
    }
    let mut buffer = Vec::new();
    file.take(cap as u64 + 1)
        .read_to_end(&mut buffer)
        .map_err(|e| format!("{}: {e}", path.display()))?;
    let truncated = buffer.len() > cap;
    buffer.truncate(cap);
    if buffer.iter().take(8192).any(|b| *b == 0) {
        return Err(format!(
            "{} looks like a binary file ({} bytes), it cannot be read as text",
            path.display(),
            meta.len()
        ));
    }
    let content = String::from_utf8_lossy(&buffer).into_owned();
    Ok(json!({
        "path": path.display().to_string(),
        "size": meta.len(),
        "offset": offset,
        "truncated": truncated,
        "content": content,
        "untrusted": true,
    }))
}

fn search(ctx: &Ctx<'_>, root: &Path, params: &Params) -> Result<Value, String> {
    let name = text(params, "name").map(|n| n.to_lowercase());
    let needle = text(params, "text");
    if name.is_none() && needle.is_none() {
        return Err(
            "search needs name (part of a file name) or text (to look for inside files)".into(),
        );
    }
    let limit = number(params, "limit")
        .map(|n| (n as usize).clamp(1, MAX_SEARCH_HITS))
        .unwrap_or(MAX_SEARCH_HITS);
    let depth = number(params, "depth")
        .map(|n| (n as usize).clamp(0, MAX_DEPTH))
        .unwrap_or(MAX_DEPTH);
    let kill = crate::control::kill::global();
    let started = Instant::now();
    let mut stack = vec![(root.to_path_buf(), 0usize)];
    let mut hits: Vec<Value> = Vec::new();
    let mut visited = 0usize;
    let mut complete = true;
    while let Some((dir, level)) = stack.pop() {
        if kill.is_killed() || started.elapsed() > SEARCH_BUDGET || visited >= MAX_VISITED {
            complete = false;
            break;
        }
        let Ok(reader) = fs::read_dir(&dir) else {
            continue;
        };
        for item in reader.flatten() {
            visited += 1;
            let path = item.path();
            if (ctx.protected)(&path).is_some() && ctx.risk != Some("R3") {
                continue;
            }
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            let file_name = item.file_name().to_string_lossy().into_owned();
            let name_ok = name
                .as_ref()
                .is_none_or(|n| file_name.to_lowercase().contains(n));
            if meta.is_dir() {
                if level < depth && !SKIP_DIRS.contains(&file_name.as_str()) {
                    stack.push((path.clone(), level + 1));
                }
                if needle.is_none() && name_ok {
                    hits.push(json!({"path": path.display().to_string(), "kind": "dir"}));
                }
            } else if meta.is_file() && name_ok {
                match &needle {
                    None => hits.push(json!({"path": path.display().to_string(), "kind": "file", "size": meta.len()})),
                    Some(needle) if meta.len() <= MAX_GREP_FILE => {
                        if let Some((line_no, line)) = grep(&path, needle) {
                            hits.push(json!({"path": path.display().to_string(), "line": line_no, "match": line}));
                        }
                    }
                    Some(_) => {}
                }
            }
            if hits.len() >= limit {
                complete = false;
                stack.clear();
                break;
            }
        }
    }
    Ok(
        json!({"root": root.display().to_string(), "hits": hits, "complete": complete, "untrusted": true}),
    )
}

fn grep(path: &Path, needle: &str) -> Option<(usize, String)> {
    let bytes = fs::read(path).ok()?;
    if bytes.iter().take(4096).any(|b| *b == 0) {
        return None;
    }
    let content = String::from_utf8_lossy(&bytes);
    let lower = needle.to_lowercase();
    content.lines().enumerate().find_map(|(i, line)| {
        line.to_lowercase()
            .contains(&lower)
            .then(|| (i + 1, line.chars().take(200).collect()))
    })
}

fn hash_file(path: &Path) -> Option<String> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() > MAX_HASH {
        return None;
    }
    let mut file = fs::File::open(path).ok()?;
    let mut hasher = Sha256::new();
    let mut chunk = [0u8; 65536];
    loop {
        let read = file.read(&mut chunk).ok()?;
        if read == 0 {
            break;
        }
        hasher.update(&chunk[..read]);
    }
    Some(
        hasher
            .finalize()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect(),
    )
}

fn record(
    ctx: &Ctx<'_>,
    op: &str,
    path: &Path,
    to: Option<&Path>,
    backup: Option<&Path>,
    hash: Option<String>,
) -> Result<u64, String> {
    ctx.journal
        .append(Record {
            id: 0,
            ts: now_ms(),
            op: op.into(),
            path: path.display().to_string(),
            to: to.map(|p| p.display().to_string()),
            backup: backup.map(|p| p.display().to_string()),
            hash,
            undone: false,
        })
        .map(|r| r.id)
}

fn write(ctx: &Ctx<'_>, path: &Path, params: &Params) -> Result<Value, String> {
    let content = params
        .get("content")
        .and_then(Value::as_str)
        .ok_or("content is required")?;
    if content.len() > MAX_WRITE {
        return Err(format!("content is larger than {MAX_WRITE} bytes"));
    }
    let overwrite = matches!(params.get("overwrite"), Some(Value::Bool(true)));
    let append = matches!(params.get("append"), Some(Value::Bool(true)));
    let parent = path.parent().ok_or("path has no parent folder")?;
    if !parent.is_dir() {
        return Err(format!(
            "folder {} does not exist, create it first",
            parent.display()
        ));
    }
    let existing = fs::symlink_metadata(path).ok();
    let mut backup: Option<PathBuf> = None;
    let mut final_bytes = content.as_bytes().to_vec();
    if let Some(meta) = &existing {
        if !meta.is_file() {
            return Err(format!(
                "{} exists and is not a regular file",
                path.display()
            ));
        }
        if !overwrite && !append {
            return Err(format!(
                "{} already exists, pass overwrite true to replace it (the old version is kept for undo) or append true to add to it",
                path.display()
            ));
        }
        if meta.len() > MAX_BACKUP {
            return Err(format!(
                "{} is too large to back up for undo",
                path.display()
            ));
        }
        let store = ctx.journal.backups();
        fs::create_dir_all(&store).map_err(|e| format!("undo store: {e}"))?;
        let copy = store.join(format!("{}-{}", now_ms(), fastrand::u32(..)));
        fs::copy(path, &copy).map_err(|e| format!("could not back up the old file: {e}"))?;
        if append {
            let mut old = fs::read(path).map_err(|e| e.to_string())?;
            old.extend_from_slice(&final_bytes);
            final_bytes = old;
        }
        backup = Some(copy);
    }
    let temp = parent.join(format!(
        ".jarvis-write-{}-{}",
        std::process::id(),
        fastrand::u32(..)
    ));
    fs::write(&temp, &final_bytes).map_err(|e| format!("could not write: {e}"))?;
    if let Some(meta) = &existing {
        let _ = fs::set_permissions(&temp, meta.permissions());
    }
    if let Err(error) = fs::rename(&temp, path) {
        let _ = fs::remove_file(&temp);
        return Err(format!("could not write {}: {error}", path.display()));
    }
    let id = record(ctx, "write", path, None, backup.as_deref(), hash_file(path))?;
    Ok(
        json!({"path": path.display().to_string(), "bytes": final_bytes.len(), "replaced": existing.is_some(), "undoId": id}),
    )
}

fn mkdir(ctx: &Ctx<'_>, path: &Path) -> Result<Value, String> {
    if path.exists() {
        return Err(format!("{} already exists", path.display()));
    }
    let mut top = path.to_path_buf();
    while let Some(parent) = top.parent() {
        if parent.exists() {
            break;
        }
        top = parent.to_path_buf();
    }
    fs::create_dir_all(path).map_err(|e| format!("could not create {}: {e}", path.display()))?;
    let id = record(ctx, "mkdir", &top, None, None, None)?;
    Ok(json!({"path": path.display().to_string(), "undoId": id}))
}

fn move_to(ctx: &Ctx<'_>, from: &Path, to: &Path) -> Result<Value, String> {
    guard_target(from)?;
    let dest = final_destination(from, to)?;
    if dest.exists() || fs::symlink_metadata(&dest).is_ok() {
        return Err(format!("{} already exists", dest.display()));
    }
    if dest.starts_with(from) {
        return Err("cannot move a folder into itself".into());
    }
    if fs::rename(from, &dest).is_err() {
        copy_tree(from, &dest, &mut 0)?;
        ctx.trash.delete(from)?;
    }
    let id = record(ctx, "move", from, Some(&dest), None, None)?;
    Ok(json!({"from": from.display().to_string(), "to": dest.display().to_string(), "undoId": id}))
}

fn copy_to(ctx: &Ctx<'_>, from: &Path, to: &Path) -> Result<Value, String> {
    let dest = final_destination(from, to)?;
    if fs::symlink_metadata(&dest).is_ok() {
        return Err(format!("{} already exists", dest.display()));
    }
    if dest.starts_with(from) {
        return Err("cannot copy a folder into itself".into());
    }
    let mut count = 0;
    if let Err(error) = copy_tree(from, &dest, &mut count) {
        let _ = ctx.trash.delete(&dest);
        return Err(error);
    }
    let id = record(ctx, "copy", from, Some(&dest), None, None)?;
    Ok(
        json!({"from": from.display().to_string(), "to": dest.display().to_string(), "entries": count, "undoId": id}),
    )
}

fn final_destination(from: &Path, to: &Path) -> Result<PathBuf, String> {
    fs::symlink_metadata(from).map_err(|e| format!("{}: {e}", from.display()))?;
    if to.is_dir() {
        let name = from.file_name().ok_or("source has no name")?;
        Ok(to.join(name))
    } else {
        let parent = to.parent().ok_or("destination has no parent folder")?;
        if !parent.is_dir() {
            return Err(format!("folder {} does not exist", parent.display()));
        }
        Ok(to.to_path_buf())
    }
}

fn copy_tree(from: &Path, to: &Path, count: &mut usize) -> Result<(), String> {
    if crate::control::kill::global().is_killed() {
        return Err("stopped by the kill switch".into());
    }
    *count += 1;
    if *count > MAX_COPY_ENTRIES {
        return Err(format!(
            "more than {MAX_COPY_ENTRIES} entries, copy it in smaller parts"
        ));
    }
    let meta = fs::symlink_metadata(from).map_err(|e| format!("{}: {e}", from.display()))?;
    if meta.file_type().is_symlink() {
        return Err(format!(
            "{} is a symbolic link, links are not copied",
            from.display()
        ));
    }
    if meta.is_dir() {
        fs::create_dir(to).map_err(|e| format!("{}: {e}", to.display()))?;
        for item in fs::read_dir(from)
            .map_err(|e| format!("{}: {e}", from.display()))?
            .flatten()
        {
            copy_tree(&item.path(), &to.join(item.file_name()), count)?;
        }
        Ok(())
    } else {
        fs::copy(from, to)
            .map(|_| ())
            .map_err(|e| format!("could not copy {}: {e}", from.display()))
    }
}

fn remove_empty_tree(path: &Path) -> Result<(), String> {
    let meta = fs::symlink_metadata(path).map_err(|e| format!("{}: {e}", path.display()))?;
    if !meta.is_dir() {
        return Err(format!("{} is not a folder", path.display()));
    }
    for item in fs::read_dir(path).map_err(|e| e.to_string())?.flatten() {
        let child = item.path();
        if !fs::symlink_metadata(&child).is_ok_and(|m| m.is_dir()) {
            return Err(format!(
                "{} has files in it now, it was not removed",
                path.display()
            ));
        }
        remove_empty_tree(&child)?;
    }
    fs::remove_dir(path).map_err(|e| format!("{}: {e}", path.display()))
}

fn guard_target(path: &Path) -> Result<(), String> {
    let home = paths::home();
    if path.parent().is_none() || path.components().count() <= 2 || home.as_deref() == Some(path) {
        return Err(format!(
            "{} is too important to move or delete",
            path.display()
        ));
    }
    Ok(())
}

fn delete(ctx: &Ctx<'_>, path: &Path) -> Result<Value, String> {
    guard_target(path)?;
    let meta = fs::symlink_metadata(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let hash = hash_file(path);
    ctx.trash.delete(path)?;
    let id = record(ctx, "delete", path, None, None, hash)?;
    Ok(
        json!({"path": path.display().to_string(), "kind": kind(&meta), "trashed": true, "undoId": id}),
    )
}

fn history(ctx: &Ctx<'_>, params: &Params) -> Result<Value, String> {
    let limit = number(params, "limit")
        .map(|n| (n as usize).clamp(1, 50))
        .unwrap_or(10);
    let items: Vec<Value> = ctx
        .journal
        .recent(limit)
        .iter()
        .map(Record::brief)
        .collect();
    Ok(json!({"operations": items}))
}

fn undo(ctx: &Ctx<'_>, params: &Params) -> Result<Value, String> {
    let record = match number(params, "id") {
        Some(id) => ctx
            .journal
            .find(id as u64)
            .ok_or_else(|| format!("no operation with id {id}"))?,
        None => ctx.journal.latest_open().ok_or("nothing to undo")?,
    };
    if record.undone {
        return Err(format!("operation {} was already undone", record.id));
    }
    let path = PathBuf::from(&record.path);
    let to = record.to.as_ref().map(PathBuf::from);
    match record.op.as_str() {
        "move" => {
            let dest = to.ok_or("the journal entry is incomplete")?;
            if fs::symlink_metadata(&path).is_ok() {
                return Err(format!(
                    "{} exists again, cannot move it back",
                    path.display()
                ));
            }
            fs::symlink_metadata(&dest).map_err(|_| format!("{} is gone", dest.display()))?;
            if fs::rename(&dest, &path).is_err() {
                copy_tree(&dest, &path, &mut 0)?;
                ctx.trash.delete(&dest)?;
            }
        }
        "copy" => {
            let dest = to.ok_or("the journal entry is incomplete")?;
            fs::symlink_metadata(&dest).map_err(|_| format!("{} is gone", dest.display()))?;
            ctx.trash.delete(&dest)?;
        }
        "mkdir" => {
            remove_empty_tree(&path)?;
        }
        "delete" => {
            if fs::symlink_metadata(&path).is_ok() {
                return Err(format!(
                    "{} exists again, cannot restore over it",
                    path.display()
                ));
            }
            ctx.trash.restore(&path)?;
        }
        "write" => {
            let current = hash_file(&path);
            if current.is_some() && record.hash.is_some() && current != record.hash {
                return Err(format!(
                    "{} changed after Jarvis wrote it, undo would lose those edits",
                    path.display()
                ));
            }
            match &record.backup {
                Some(backup) => {
                    fs::copy(backup, &path)
                        .map_err(|e| format!("could not restore the old version: {e}"))?;
                }
                None => ctx.trash.delete(&path)?,
            }
        }
        other => return Err(format!("cannot undo '{other}'")),
    }
    ctx.journal.mark_undone(record.id)?;
    Ok(json!({"undone": record.id, "op": record.op, "path": record.path}))
}

#[cfg(test)]
mod tests {
    use super::*;

    struct FakeTrash {
        dir: PathBuf,
    }

    impl Trash for FakeTrash {
        fn delete(&self, path: &Path) -> Result<(), String> {
            let slot = self.dir.join(path.to_string_lossy().replace('/', "%"));
            fs::create_dir_all(&self.dir).map_err(|e| e.to_string())?;
            fs::rename(path, slot).map_err(|e| e.to_string())
        }

        fn restore(&self, path: &Path) -> Result<(), String> {
            let slot = self.dir.join(path.to_string_lossy().replace('/', "%"));
            fs::rename(slot, path).map_err(|e| e.to_string())
        }
    }

    struct Rig {
        root: PathBuf,
        trash: FakeTrash,
    }

    impl Rig {
        fn new(name: &str) -> Self {
            let root =
                std::env::temp_dir().join(format!("jarvis-files-{name}-{}", std::process::id()));
            let _ = fs::remove_dir_all(&root);
            fs::create_dir_all(root.join("home/docs")).unwrap();
            let trash = FakeTrash {
                dir: root.join("trash"),
            };
            Self { root, trash }
        }

        fn p(&self, rel: &str) -> String {
            self.root.join("home").join(rel).display().to_string()
        }

        fn call(&self, value: Value, risk: Option<&str>) -> Outcome {
            let home = self.root.join("home");
            let secret = home.join("secret");
            let protect =
                move |path: &Path| path.starts_with(&secret).then(|| "test secret".to_string());
            let ctx = Ctx {
                journal: Journal::new(self.root.join("journal")),
                trash: &self.trash,
                home: Some(home),
                protected: &protect,
                risk,
            };
            run_with(&ctx, value.as_object().unwrap())
        }
    }

    impl Drop for Rig {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    fn ok(outcome: Outcome) -> Value {
        assert!(outcome.success, "{:?}", outcome.error);
        outcome.data.unwrap()
    }

    #[test]
    fn writes_reads_lists_and_stats() {
        let rig = Rig::new("basic");
        let file = rig.p("docs/a.txt");
        ok(rig.call(
            json!({"action": "write", "path": file, "content": "hello"}),
            Some("R2"),
        ));
        let read = ok(rig.call(json!({"action": "read", "path": file}), Some("R0")));
        assert_eq!(read["content"], "hello");
        assert_eq!(read["untrusted"], true);
        let list = ok(rig.call(json!({"action": "list", "path": rig.p("docs")}), Some("R0")));
        assert_eq!(list["entries"][0]["name"], "a.txt");
        let stat = ok(rig.call(json!({"action": "stat", "path": file}), Some("R0")));
        assert_eq!(stat["size"], 5);
    }

    #[test]
    fn reads_are_capped_and_binaries_refused() {
        let rig = Rig::new("read");
        fs::write(rig.root.join("home/big.txt"), "x".repeat(5000)).unwrap();
        let read = ok(rig.call(
            json!({"action": "read", "path": rig.p("big.txt"), "maxBytes": 100}),
            None,
        ));
        assert_eq!(read["content"].as_str().unwrap().len(), 100);
        assert_eq!(read["truncated"], true);
        fs::write(rig.root.join("home/bin"), [0u8, 1, 2]).unwrap();
        let bin = rig.call(json!({"action": "read", "path": rig.p("bin")}), None);
        assert!(bin.error.unwrap().contains("binary"));
    }

    #[test]
    fn overwriting_needs_a_flag_and_can_be_undone() {
        let rig = Rig::new("overwrite");
        let file = rig.p("n.txt");
        ok(rig.call(
            json!({"action": "write", "path": file, "content": "one"}),
            None,
        ));
        let refused = rig.call(
            json!({"action": "write", "path": file, "content": "two"}),
            None,
        );
        assert!(refused.error.unwrap().contains("overwrite"));
        ok(rig.call(
            json!({"action": "write", "path": file, "content": "two", "overwrite": true}),
            None,
        ));
        assert_eq!(fs::read_to_string(&file).unwrap(), "two");
        ok(rig.call(json!({"action": "undo"}), None));
        assert_eq!(fs::read_to_string(&file).unwrap(), "one");
        ok(rig.call(json!({"action": "undo"}), None));
        assert!(!Path::new(&file).exists());
    }

    #[test]
    fn undo_refuses_when_the_file_changed_since() {
        let rig = Rig::new("changed");
        let file = rig.p("n.txt");
        ok(rig.call(
            json!({"action": "write", "path": file, "content": "one"}),
            None,
        ));
        fs::write(&file, "edited by hand").unwrap();
        let out = rig.call(json!({"action": "undo"}), None);
        assert!(out.error.unwrap().contains("changed"));
        assert_eq!(fs::read_to_string(&file).unwrap(), "edited by hand");
    }

    #[test]
    fn append_adds_to_the_end() {
        let rig = Rig::new("append");
        let file = rig.p("log.txt");
        ok(rig.call(
            json!({"action": "write", "path": file, "content": "a"}),
            None,
        ));
        ok(rig.call(
            json!({"action": "write", "path": file, "content": "b", "append": true}),
            None,
        ));
        assert_eq!(fs::read_to_string(&file).unwrap(), "ab");
    }

    #[test]
    fn move_and_copy_never_overwrite_and_undo_cleanly() {
        let rig = Rig::new("move");
        let a = rig.p("docs/a.txt");
        fs::write(&a, "A").unwrap();
        let moved = ok(rig.call(
            json!({"action": "move", "path": a, "to": rig.p("b.txt")}),
            None,
        ));
        assert!(Path::new(&rig.p("b.txt")).exists() && !Path::new(&a).exists());
        assert!(moved["undoId"].as_u64().is_some());
        fs::write(&a, "other").unwrap();
        let clash = rig.call(
            json!({"action": "move", "path": rig.p("b.txt"), "to": a}),
            None,
        );
        assert!(clash.error.unwrap().contains("already exists"));
        fs::remove_file(&a).unwrap();
        ok(rig.call(json!({"action": "undo", "id": moved["undoId"]}), None));
        assert_eq!(fs::read_to_string(&a).unwrap(), "A");
        let copied = ok(rig.call(
            json!({"action": "copy", "path": a, "to": rig.p("c.txt")}),
            None,
        ));
        assert!(Path::new(&rig.p("c.txt")).exists());
        ok(rig.call(json!({"action": "undo", "id": copied["undoId"]}), None));
        assert!(!Path::new(&rig.p("c.txt")).exists());
        assert!(Path::new(&a).exists());
    }

    #[test]
    fn copy_handles_folders_and_refuses_links() {
        let rig = Rig::new("tree");
        fs::create_dir_all(rig.root.join("home/src/sub")).unwrap();
        fs::write(rig.root.join("home/src/sub/f"), "1").unwrap();
        let out = ok(rig.call(
            json!({"action": "copy", "path": rig.p("src"), "to": rig.p("dst")}),
            None,
        ));
        assert_eq!(out["entries"], 3);
        assert_eq!(fs::read_to_string(rig.p("dst/sub/f")).unwrap(), "1");
        std::os::unix::fs::symlink("/etc/hostname", rig.root.join("home/src/link")).unwrap();
        let refused = rig.call(
            json!({"action": "copy", "path": rig.p("src"), "to": rig.p("dst2")}),
            None,
        );
        assert!(refused.error.unwrap().contains("symbolic link"));
        assert!(!Path::new(&rig.p("dst2")).exists());
    }

    #[test]
    fn delete_goes_to_the_trash_and_comes_back() {
        let rig = Rig::new("delete");
        let file = rig.p("docs/gone.txt");
        fs::write(&file, "data").unwrap();
        let out = ok(rig.call(json!({"action": "delete", "path": file}), None));
        assert_eq!(out["trashed"], true);
        assert!(!Path::new(&file).exists());
        assert!(rig.trash.dir.read_dir().unwrap().count() == 1);
        ok(rig.call(json!({"action": "undo"}), None));
        assert_eq!(fs::read_to_string(&file).unwrap(), "data");
    }

    #[test]
    fn mkdir_is_undone_only_when_empty() {
        let rig = Rig::new("mkdir");
        let dir = rig.p("a/b/c");
        let out = ok(rig.call(json!({"action": "mkdir", "path": dir}), None));
        assert!(Path::new(&dir).is_dir());
        fs::write(format!("{dir}/f"), "x").unwrap();
        assert!(
            !rig.call(json!({"action": "undo", "id": out["undoId"]}), None)
                .success
        );
        fs::remove_file(format!("{dir}/f")).unwrap();
        ok(rig.call(json!({"action": "undo", "id": out["undoId"]}), None));
        assert!(!Path::new(&rig.p("a")).exists());
    }

    #[test]
    fn protected_paths_need_the_top_tier() {
        let rig = Rig::new("protected");
        fs::create_dir_all(rig.root.join("home/secret")).unwrap();
        fs::write(rig.root.join("home/secret/k"), "key").unwrap();
        let file = rig.p("secret/k");
        let refused = rig.call(json!({"action": "read", "path": file}), Some("R0"));
        assert!(refused.error.unwrap().contains("protected"));
        assert!(
            !rig.call(json!({"action": "delete", "path": file}), Some("R2"))
                .success
        );
        assert!(
            !rig.call(
                json!({"action": "move", "path": rig.p("docs"), "to": rig.p("secret/x")}),
                Some("R2")
            )
            .success
        );
        let allowed = ok(rig.call(json!({"action": "read", "path": file}), Some("R3")));
        assert_eq!(allowed["content"], "key");
    }

    #[test]
    fn listing_and_search_skip_protected_entries() {
        let rig = Rig::new("hide");
        fs::create_dir_all(rig.root.join("home/secret")).unwrap();
        fs::write(rig.root.join("home/secret/needle.txt"), "needle").unwrap();
        fs::write(rig.root.join("home/docs/needle.txt"), "a needle here").unwrap();
        let list = ok(rig.call(json!({"action": "list", "path": rig.p("")}), Some("R0")));
        let names: Vec<&str> = list["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e["name"].as_str().unwrap())
            .collect();
        assert_eq!(names, vec!["docs"]);
        let found = ok(rig.call(
            json!({"action": "search", "path": rig.p(""), "name": "needle"}),
            Some("R0"),
        ));
        assert_eq!(found["hits"].as_array().unwrap().len(), 1);
        let inside = ok(rig.call(
            json!({"action": "search", "path": rig.p(""), "text": "A NEEDLE"}),
            Some("R0"),
        ));
        assert_eq!(inside["hits"][0]["line"], 1);
    }

    #[test]
    fn relative_paths_and_bad_input_are_rejected() {
        let rig = Rig::new("bad");
        assert!(
            !rig.call(json!({"action": "read", "path": "docs/a"}), None)
                .success
        );
        assert!(!rig.call(json!({"action": "read"}), None).success);
        assert!(!rig.call(json!({"action": "nuke"}), None).success);
        assert!(
            !rig.call(json!({"action": "delete", "path": "/"}), None)
                .success
        );
        assert!(
            !rig.call(json!({"action": "delete", "path": "/etc"}), None)
                .success
        );
    }

    #[test]
    fn history_lists_newest_first_and_an_undo_cannot_repeat() {
        let rig = Rig::new("history");
        ok(rig.call(json!({"action": "mkdir", "path": rig.p("x")}), None));
        ok(rig.call(json!({"action": "mkdir", "path": rig.p("y")}), None));
        let history = ok(rig.call(json!({"action": "history"}), None));
        assert_eq!(history["operations"][0]["path"], rig.p("y"));
        ok(rig.call(json!({"action": "undo", "id": 2}), None));
        assert!(!rig.call(json!({"action": "undo", "id": 2}), None).success);
        assert!(!rig.call(json!({"action": "undo", "id": 99}), None).success);
    }
}
