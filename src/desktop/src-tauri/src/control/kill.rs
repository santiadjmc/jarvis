use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{LazyLock, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tokio::sync::watch;

const FILE: &str = "killed.json";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KillInfo {
    pub since: u64,
    pub source: String,
}

pub struct KillSwitch {
    killed: AtomicBool,
    info: Mutex<Option<KillInfo>>,
    path: Mutex<Option<PathBuf>>,
    tx: watch::Sender<bool>,
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

impl Default for KillSwitch {
    fn default() -> Self {
        Self::new()
    }
}

impl KillSwitch {
    pub fn new() -> Self {
        let (tx, _) = watch::channel(false);
        Self {
            killed: AtomicBool::new(false),
            info: Mutex::new(None),
            path: Mutex::new(None),
            tx,
        }
    }

    pub fn attach(&self, dir: &Path) {
        let file = dir.join(FILE);
        let restored = std::fs::read_to_string(&file)
            .ok()
            .and_then(|text| serde_json::from_str::<KillInfo>(&text).ok());
        *self.path.lock().unwrap_or_else(|e| e.into_inner()) = Some(file);
        if let Some(info) = restored {
            *self.info.lock().unwrap_or_else(|e| e.into_inner()) = Some(info);
            self.killed.store(true, Ordering::SeqCst);
            self.tx.send_replace(true);
        }
    }

    pub fn is_killed(&self) -> bool {
        self.killed.load(Ordering::SeqCst)
    }

    pub fn info(&self) -> Option<KillInfo> {
        self.info.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    pub fn subscribe(&self) -> watch::Receiver<bool> {
        self.tx.subscribe()
    }

    pub fn trigger(&self, source: &str) -> bool {
        let changed = !self.killed.swap(true, Ordering::SeqCst);
        if changed {
            let info = KillInfo {
                since: now_ms(),
                source: source.to_string(),
            };
            self.persist(Some(&info));
            *self.info.lock().unwrap_or_else(|e| e.into_inner()) = Some(info);
        }
        self.tx.send_replace(true);
        changed
    }

    pub fn resume(&self) -> bool {
        let changed = self.killed.swap(false, Ordering::SeqCst);
        if changed {
            self.persist(None);
            *self.info.lock().unwrap_or_else(|e| e.into_inner()) = None;
        }
        self.tx.send_replace(false);
        changed
    }

    fn persist(&self, info: Option<&KillInfo>) {
        let guard = self.path.lock().unwrap_or_else(|e| e.into_inner());
        let Some(path) = guard.as_ref() else {
            return;
        };
        match info {
            Some(info) => {
                if let Some(parent) = path.parent() {
                    let _ = std::fs::create_dir_all(parent);
                }
                if let Ok(text) = serde_json::to_string(info) {
                    if let Err(error) = std::fs::write(path, text) {
                        log::warn!("could not remember the kill switch state: {error}");
                    }
                }
            }
            None => {
                let _ = std::fs::remove_file(path);
            }
        }
    }
}

static GLOBAL: LazyLock<KillSwitch> = LazyLock::new(KillSwitch::new);

pub fn global() -> &'static KillSwitch {
    &GLOBAL
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("jarvis-kill-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn triggering_is_idempotent_and_resume_needs_a_deliberate_call() {
        let kill = KillSwitch::new();
        assert!(!kill.is_killed());
        assert!(kill.trigger("hotkey"));
        assert!(!kill.trigger("tray"));
        assert_eq!(kill.info().unwrap().source, "hotkey");
        assert!(kill.is_killed());
        assert!(kill.resume());
        assert!(!kill.is_killed());
        assert!(!kill.resume());
        assert!(kill.info().is_none());
    }

    #[test]
    fn the_state_survives_a_restart() {
        let dir = scratch("persist");
        let first = KillSwitch::new();
        first.attach(&dir);
        first.trigger("tray");
        let second = KillSwitch::new();
        second.attach(&dir);
        assert!(second.is_killed());
        assert_eq!(second.info().unwrap().source, "tray");
        second.resume();
        let third = KillSwitch::new();
        third.attach(&dir);
        assert!(!third.is_killed());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_garbled_state_file_does_not_block_startup() {
        let dir = scratch("garbled");
        std::fs::write(dir.join(FILE), "{not json").unwrap();
        let kill = KillSwitch::new();
        kill.attach(&dir);
        assert!(!kill.is_killed());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn waiters_wake_when_the_switch_is_pulled() {
        let kill = KillSwitch::new();
        let mut rx = kill.subscribe();
        kill.trigger("hotkey");
        rx.wait_for(|killed| *killed).await.unwrap();
    }
}
