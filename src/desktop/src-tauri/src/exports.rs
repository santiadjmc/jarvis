use std::fs::OpenOptions;
use std::io::Write;
use std::path::{Path, PathBuf};

const MAX_NAME: usize = 80;
const MAX_BYTES: usize = 512 * 1024 * 1024;

pub fn safe_file_name(raw: &str) -> String {
    let stem: String = raw
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.') {
                c
            } else {
                '-'
            }
        })
        .collect();
    let trimmed = stem.trim_matches(|c| c == '.' || c == '-');
    let mut name: String = trimmed.chars().take(MAX_NAME).collect();
    if name.is_empty() {
        name = "jarvis-export.json".to_string();
    }
    name
}

fn numbered(name: &str, attempt: u32) -> String {
    if attempt == 0 {
        return name.to_string();
    }
    match name.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() => format!("{stem}-{attempt}.{ext}"),
        _ => format!("{name}-{attempt}"),
    }
}

pub fn write_export(dir: &Path, raw_name: &str, bytes: &[u8]) -> std::io::Result<PathBuf> {
    if bytes.len() > MAX_BYTES {
        return Err(std::io::Error::other("the export is too large to save"));
    }
    std::fs::create_dir_all(dir)?;
    let name = safe_file_name(raw_name);
    for attempt in 0..1000 {
        let path = dir.join(numbered(&name, attempt));
        match OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(mut file) => {
                file.write_all(bytes)?;
                file.flush()?;
                return Ok(path);
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error),
        }
    }
    Err(std::io::Error::other("could not find a free file name"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "jarvis-export-{tag}-{}-{}",
            std::process::id(),
            fastrand::u64(..)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn names_are_reduced_to_a_safe_base_name() {
        assert_eq!(safe_file_name("../../etc/passwd"), "passwd");
        assert_eq!(safe_file_name("C:\\Users\\me\\chats.json"), "chats.json");
        assert_eq!(
            safe_file_name("my chats (2026).json"),
            "my-chats--2026-.json"
        );
        assert_eq!(safe_file_name(""), "jarvis-export.json");
        assert_eq!(safe_file_name("..."), "jarvis-export.json");
        assert_eq!(safe_file_name(&"a".repeat(300)).len(), MAX_NAME);
    }

    #[test]
    fn existing_files_are_never_overwritten() {
        let dir = scratch("unique");
        let first = write_export(&dir, "chats.json", b"one").unwrap();
        let second = write_export(&dir, "chats.json", b"two").unwrap();
        assert_ne!(first, second);
        assert_eq!(std::fs::read(&first).unwrap(), b"one");
        assert_eq!(std::fs::read(&second).unwrap(), b"two");
        assert_eq!(second.file_name().unwrap(), "chats-1.json");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_directory_is_created_when_missing() {
        let dir = scratch("create").join("nested");
        let path = write_export(&dir, "a.json", b"{}").unwrap();
        assert!(path.starts_with(&dir));
        let _ = std::fs::remove_dir_all(dir.parent().unwrap());
    }
}
