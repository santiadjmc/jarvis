use std::path::{Component, Path, PathBuf};

pub fn home() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
}

pub fn expand(raw: &str) -> Result<PathBuf, String> {
    expand_with(raw, home().as_deref())
}

pub fn expand_with(raw: &str, home: Option<&Path>) -> Result<PathBuf, String> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Err("path is empty".into());
    }
    if raw.contains('\0') {
        return Err("path contains a null byte".into());
    }
    let path = if raw == "~" {
        home.ok_or("cannot find the home directory")?.to_path_buf()
    } else if let Some(rest) = raw.strip_prefix("~/") {
        home.ok_or("cannot find the home directory")?.join(rest)
    } else {
        PathBuf::from(raw)
    };
    if !path.is_absolute() {
        return Err("path must be absolute or start with ~".into());
    }
    Ok(clean(&path))
}

pub fn clean(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::ParentDir => {
                if !matches!(
                    out.components().next_back(),
                    Some(Component::RootDir) | None
                ) {
                    out.pop();
                }
            }
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn home() -> PathBuf {
        PathBuf::from("/home/ana")
    }

    #[test]
    fn expands_the_home_shortcut_and_rejects_relative_paths() {
        assert_eq!(
            expand_with("~/docs/../a.txt", Some(&home())).unwrap(),
            PathBuf::from("/home/ana/a.txt")
        );
        assert_eq!(expand_with("~", Some(&home())).unwrap(), home());
        assert!(expand_with("docs/a", Some(&home())).is_err());
        assert!(expand_with("  ", Some(&home())).is_err());
        assert!(expand_with("/a\0b", Some(&home())).is_err());
        assert!(expand_with("~/x", None).is_err());
    }

    #[test]
    fn cleaning_cannot_climb_above_the_root() {
        assert_eq!(clean(Path::new("/../../etc")), PathBuf::from("/etc"));
        assert_eq!(clean(Path::new("/a/./b/../c")), PathBuf::from("/a/c"));
    }
}
