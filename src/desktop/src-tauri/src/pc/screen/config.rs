use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use serde::{Deserialize, Serialize};

pub const MIN_LONG_EDGE: u32 = 256;
pub const MAX_LONG_EDGE: u32 = 4096;
pub const DEFAULT_LONG_EDGE: u32 = 1280;
const MAX_PATTERNS: usize = 64;
const MAX_PATTERN_LEN: usize = 80;
const FILE: &str = "screen.json";

static DIR: OnceLock<PathBuf> = OnceLock::new();

pub fn set_dir(dir: PathBuf) {
    let _ = DIR.set(dir);
}

pub fn dir() -> Option<&'static Path> {
    DIR.get().map(PathBuf::as_path)
}

pub const DEFAULT_SENSITIVE: [&str; 14] = [
    "keepassxc",
    "keepass",
    "bitwarden",
    "1password",
    "lastpass",
    "enpass",
    "dashlane",
    "nordpass",
    "proton pass",
    "protonpass",
    "kwalletmanager",
    "seahorse",
    "authy",
    "yubico authenticator",
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ScreenConfig {
    pub long_edge: u32,
    pub redact_apps: Vec<String>,
    pub sensitive_apps: Vec<String>,
}

impl Default for ScreenConfig {
    fn default() -> Self {
        let defaults: Vec<String> = DEFAULT_SENSITIVE.iter().map(|s| s.to_string()).collect();
        Self {
            long_edge: DEFAULT_LONG_EDGE,
            redact_apps: defaults.clone(),
            sensitive_apps: defaults,
        }
    }
}

fn clean_patterns(list: Vec<String>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for item in list {
        let pattern: String = item.trim().chars().take(MAX_PATTERN_LEN).collect();
        let pattern = pattern.to_lowercase();
        if !pattern.is_empty() && !out.contains(&pattern) {
            out.push(pattern);
        }
        if out.len() >= MAX_PATTERNS {
            break;
        }
    }
    out
}

impl ScreenConfig {
    pub fn sanitised(mut self) -> Self {
        self.long_edge = self.long_edge.clamp(MIN_LONG_EDGE, MAX_LONG_EDGE);
        self.redact_apps = clean_patterns(self.redact_apps);
        self.sensitive_apps = clean_patterns(self.sensitive_apps);
        self
    }

    pub fn load_from(dir: &Path) -> Self {
        fs::read_to_string(dir.join(FILE))
            .ok()
            .and_then(|text| serde_json::from_str::<Self>(&text).ok())
            .unwrap_or_default()
            .sanitised()
    }

    pub fn load() -> Self {
        dir().map(Self::load_from).unwrap_or_default()
    }

    pub fn save_to(&self, dir: &Path) -> Result<Self, String> {
        let clean = self.clone().sanitised();
        let text = serde_json::to_string_pretty(&clean).map_err(|e| e.to_string())?;
        write_atomic(&dir.join(FILE), text.as_bytes())?;
        Ok(clean)
    }
}

pub fn matches(patterns: &[String], app: &str, title: &str) -> bool {
    let app = app.to_lowercase();
    let title = title.to_lowercase();
    patterns
        .iter()
        .any(|p| !p.is_empty() && (app.contains(p.as_str()) || title.contains(p.as_str())))
}

pub fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path.parent().ok_or("the settings folder is unknown")?;
    fs::create_dir_all(parent)
        .map_err(|e| format!("could not create {}: {e}", parent.display()))?;
    let tmp = path.with_extension(format!("tmp{}", std::process::id()));
    let result = (|| -> std::io::Result<()> {
        let mut file = fs::File::create(&tmp)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(fs::Permissions::from_mode(0o600))?;
        }
        file.write_all(bytes)?;
        file.sync_all()?;
        fs::rename(&tmp, path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result.map_err(|e| format!("could not save {}: {e}", path.display()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("jarvis-screen-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn defaults_cover_password_managers_and_a_sane_size() {
        let config = ScreenConfig::default();
        assert_eq!(config.long_edge, 1280);
        assert!(config.redact_apps.iter().any(|p| p == "keepassxc"));
        assert!(config.sensitive_apps.iter().any(|p| p == "bitwarden"));
    }

    #[test]
    fn sanitising_clamps_dedupes_and_lowercases() {
        let config = ScreenConfig {
            long_edge: 99999,
            redact_apps: vec!["  KeePass ".into(), "keepass".into(), "".into()],
            sensitive_apps: vec!["x".repeat(500)],
        }
        .sanitised();
        assert_eq!(config.long_edge, MAX_LONG_EDGE);
        assert_eq!(config.redact_apps, vec!["keepass".to_string()]);
        assert_eq!(config.sensitive_apps[0].len(), MAX_PATTERN_LEN);
        let small = ScreenConfig {
            long_edge: 3,
            ..ScreenConfig::default()
        }
        .sanitised();
        assert_eq!(small.long_edge, MIN_LONG_EDGE);
    }

    #[test]
    fn saving_is_atomic_and_loading_survives_garbage() {
        let dir = scratch("save");
        assert_eq!(ScreenConfig::load_from(&dir), ScreenConfig::default());
        let config = ScreenConfig {
            long_edge: 1600,
            redact_apps: vec!["Vault".into()],
            sensitive_apps: vec![],
        };
        let saved = config.save_to(&dir).unwrap();
        assert_eq!(saved.redact_apps, vec!["vault".to_string()]);
        assert_eq!(ScreenConfig::load_from(&dir), saved);
        let leftovers = fs::read_dir(&dir).unwrap().count();
        assert_eq!(leftovers, 1);
        fs::write(dir.join(FILE), "{ not json").unwrap();
        assert_eq!(ScreenConfig::load_from(&dir), ScreenConfig::default());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn matching_looks_at_the_app_and_the_title_ignoring_case() {
        let patterns = vec!["keepassxc".to_string(), "vault".to_string()];
        assert!(matches(&patterns, "org.keepassxc.KeePassXC", "x"));
        assert!(matches(&patterns, "firefox", "My Vault - Mozilla"));
        assert!(!matches(&patterns, "kate", "notes"));
        assert!(!matches(&[], "kate", "notes"));
    }
}
