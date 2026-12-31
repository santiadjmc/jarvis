use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;

static EXTRA: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());

const HOME_PROTECTED: [&str; 24] = [
    ".ssh",
    ".gnupg",
    ".password-store",
    ".local/share/keyrings",
    ".local/share/kwalletd",
    ".kde/share/apps/kwallet",
    ".config/kwalletrc",
    ".config/google-chrome",
    ".config/chromium",
    ".config/vivaldi",
    ".config/vivaldi-snapshot",
    ".config/BraveSoftware",
    ".config/microsoft-edge",
    ".config/opera",
    ".mozilla",
    ".librewolf",
    ".aws",
    ".kube",
    ".netrc",
    ".git-credentials",
    ".config/gh",
    ".docker/config.json",
    ".config/rclone",
    ".claude",
];

const SYSTEM_PROTECTED: [&str; 8] = [
    "/etc/shadow",
    "/etc/gshadow",
    "/etc/sudoers",
    "/etc/sudoers.d",
    "/etc/ssh",
    "/root",
    "/opt/jarvis",
    "/var/lib/jarvis",
];

const ANYWHERE: [&str; 4] = [".ssh", ".gnupg", "keyrings", "kwalletd"];

pub fn set_extra(paths: Vec<PathBuf>) {
    *EXTRA.lock().unwrap_or_else(|e| e.into_inner()) = paths;
}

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

pub fn resolve(path: &Path) -> PathBuf {
    let mut rest: Vec<std::ffi::OsString> = Vec::new();
    let mut probe = path.to_path_buf();
    loop {
        if let Ok(real) = std::fs::canonicalize(&probe) {
            let mut out = real;
            for part in rest.iter().rev() {
                out.push(part);
            }
            return out;
        }
        match (probe.file_name().map(|n| n.to_os_string()), probe.parent()) {
            (Some(name), Some(parent)) => {
                rest.push(name);
                probe = parent.to_path_buf();
            }
            _ => return path.to_path_buf(),
        }
    }
}

pub fn protected_reason(path: &Path) -> Option<String> {
    let extras = EXTRA.lock().unwrap_or_else(|e| e.into_inner()).clone();
    protected_with(path, home().as_deref(), &extras)
}

pub fn protected_with(path: &Path, home: Option<&Path>, extras: &[PathBuf]) -> Option<String> {
    let lexical = clean(path);
    let resolved = resolve(&lexical);
    for candidate in [&lexical, &resolved] {
        if let Some(reason) = check(candidate, home, extras) {
            return Some(reason);
        }
    }
    None
}

fn check(path: &Path, home: Option<&Path>, extras: &[PathBuf]) -> Option<String> {
    if let Some(home) = home {
        let home_real = resolve(home);
        for base in [home, home_real.as_path()] {
            for rel in HOME_PROTECTED {
                if path.starts_with(base.join(rel)) {
                    return Some(format!("~/{rel} holds credentials or private profiles"));
                }
            }
        }
    }
    for fixed in SYSTEM_PROTECTED {
        if path.starts_with(fixed) {
            return Some(format!("{fixed} is a protected location"));
        }
    }
    for extra in extras {
        if path.starts_with(extra) || path.starts_with(resolve(extra)) {
            return Some("the Jarvis data folder is protected".into());
        }
    }
    for component in path.components() {
        if let Component::Normal(name) = component {
            if let Some(name) = name.to_str() {
                if ANYWHERE.contains(&name) {
                    return Some(format!("{name} folders hold credentials"));
                }
            }
        }
    }
    None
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

    #[test]
    fn credential_locations_are_protected() {
        let h = home();
        for path in [
            "/home/ana/.ssh/id_ed25519",
            "/home/ana/.ssh",
            "/home/ana/.local/share/keyrings/login.keyring",
            "/home/ana/.config/vivaldi/Default/Cookies",
            "/home/ana/.mozilla/firefox/x.default/logins.json",
            "/etc/sudoers.d/90-x",
            "/home/other/.gnupg/pubring.kbx",
            "/home/ana/docs/../.ssh/config",
        ] {
            assert!(
                protected_with(Path::new(path), Some(&h), &[]).is_some(),
                "{path}"
            );
        }
    }

    #[test]
    fn ordinary_paths_are_not_protected() {
        let h = home();
        for path in [
            "/home/ana/Documents/a.txt",
            "/home/ana/.config/kitty/kitty.conf",
            "/home/ana/.sshfoo",
            "/tmp/x",
        ] {
            assert!(
                protected_with(Path::new(path), Some(&h), &[]).is_none(),
                "{path}"
            );
        }
    }

    #[test]
    fn extra_folders_such_as_the_data_dir_are_protected() {
        let extras = vec![PathBuf::from("/home/ana/.local/share/jarvis-data")];
        assert!(protected_with(
            Path::new("/home/ana/.local/share/jarvis-data/control/audit.jsonl"),
            Some(&home()),
            &extras
        )
        .is_some());
    }

    #[test]
    fn symlinks_into_protected_places_are_caught() {
        let base = std::env::temp_dir().join(format!("jarvis-paths-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let ssh = base.join("home/.ssh");
        std::fs::create_dir_all(&ssh).unwrap();
        std::fs::create_dir_all(base.join("home/docs")).unwrap();
        std::os::unix::fs::symlink(&ssh, base.join("home/docs/link")).unwrap();
        let h = base.join("home");
        assert!(protected_with(&h.join("docs/link/id_rsa"), Some(&h), &[]).is_some());
        let _ = std::fs::remove_dir_all(&base);
    }
}
