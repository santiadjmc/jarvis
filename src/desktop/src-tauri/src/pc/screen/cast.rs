use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::super::env::{Env, Notification};
use super::config::write_atomic;

const FILE: &str = "cast.json";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CastError {
    Declined,
    Revoked,
    Unsupported(String),
    Failed(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CastShot {
    pub png: Vec<u8>,
    pub token: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum Standing {
    #[default]
    None,
    Ready,
    Revoked,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Saved {
    pub standing: Standing,
    pub token: Option<String>,
    pub granted_at: u64,
    pub renewed_at: u64,
    pub uses: u64,
    pub reason: Option<String>,
    pub notified: bool,
}

pub struct Store {
    path: PathBuf,
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

impl Store {
    pub fn in_dir(dir: &Path) -> Self {
        Self {
            path: dir.join(FILE),
        }
    }

    pub fn load(&self) -> Saved {
        fs::read_to_string(&self.path)
            .ok()
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or_default()
    }

    pub fn save(&self, saved: &Saved) -> Result<(), String> {
        let text = serde_json::to_string(saved).map_err(|e| e.to_string())?;
        write_atomic(&self.path, text.as_bytes())
    }

    pub fn forget(&self) -> Result<(), String> {
        match fs::remove_file(&self.path) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(format!("could not forget the permission: {e}")),
        }
    }
}

pub fn status(env: &Env<'_>, store: &Store) -> Value {
    let saved = store.load();
    let (state, reason) = match env.bus.cast_support() {
        Err(reason) => ("unsupported", Some(reason)),
        Ok(()) => match saved.standing {
            Standing::Ready if saved.token.is_some() => ("ready", None),
            Standing::Revoked => ("revoked", saved.reason.clone()),
            _ => ("needs_consent", None),
        },
    };
    json!({
        "state": state,
        "reason": reason,
        "grantedAt": saved.granted_at,
        "renewedAt": saved.renewed_at,
        "uses": saved.uses,
    })
}

pub fn ready(env: &Env<'_>, store: &Store) -> bool {
    let saved = store.load();
    env.bus.cast_support().is_ok() && saved.standing == Standing::Ready && saved.token.is_some()
}

pub const CONSENT_HINT: &str =
    "Screen sharing is not allowed yet. Open the Control Center, Screen capture, and choose Grant access once.";

pub fn capture(env: &Env<'_>, store: &Store) -> Result<Vec<u8>, String> {
    let mut saved = store.load();
    let token = match (&saved.standing, &saved.token) {
        (Standing::Ready, Some(token)) => token.clone(),
        (Standing::Revoked, _) => {
            return Err(format!(
                "Screen sharing permission was lost ({}). Open the Control Center, Screen capture, and choose Grant access.",
                saved.reason.as_deref().unwrap_or("revoked")
            ))
        }
        _ => return Err(CONSENT_HINT.to_string()),
    };
    match env.bus.cast_shot(Some(&token), false) {
        Ok(shot) => {
            if let Some(next) = shot.token.filter(|t| !t.is_empty()) {
                saved.token = Some(next);
            }
            saved.renewed_at = now();
            saved.uses += 1;
            store.save(&saved)?;
            Ok(shot.png)
        }
        Err(CastError::Declined) | Err(CastError::Revoked) => {
            saved.standing = Standing::Revoked;
            saved.token = None;
            saved.reason = Some("the desktop no longer accepts the saved permission".into());
            if !saved.notified {
                let note = Notification {
                    summary: "Jarvis can no longer see the screen".into(),
                    body: "The screen sharing permission was revoked or expired. Open Jarvis, Control Center, Screen capture to grant it again.".into(),
                    urgency: 1,
                    timeout_ms: 0,
                    actions: Vec::new(),
                };
                saved.notified = env.bus.notify(&note).is_ok();
            }
            store.save(&saved)?;
            Err(format!(
                "Screen sharing permission was revoked or expired. The owner has been told once. {CONSENT_HINT}"
            ))
        }
        Err(CastError::Unsupported(reason)) => Err(reason),
        Err(CastError::Failed(reason)) => Err(format!("Screen sharing failed: {reason}")),
    }
}

pub fn consent(env: &Env<'_>, store: &Store) -> Result<Value, String> {
    env.bus.cast_support()?;
    match env.bus.cast_shot(None, true) {
        Ok(shot) => {
            let token = shot
                .token
                .filter(|t| !t.is_empty())
                .ok_or("The desktop did not hand out a permission that can be remembered. Screenshots will use another method.")?;
            let stamp = now();
            store.save(&Saved {
                standing: Standing::Ready,
                token: Some(token),
                granted_at: stamp,
                renewed_at: stamp,
                uses: 0,
                reason: None,
                notified: false,
            })?;
            Ok(status(env, store))
        }
        Err(CastError::Declined) => {
            Err("Screen sharing was declined in the permission dialog.".into())
        }
        Err(CastError::Revoked) => Err("The desktop refused screen sharing.".into()),
        Err(CastError::Unsupported(reason)) => Err(reason),
        Err(CastError::Failed(reason)) => Err(format!("Screen sharing failed: {reason}")),
    }
}

#[cfg(test)]
mod tests {
    use super::super::super::env::fake::Fakes;
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("jarvis-cast-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn shot(token: Option<&str>) -> Result<CastShot, CastError> {
        Ok(CastShot {
            png: vec![1, 2, 3],
            token: token.map(str::to_string),
        })
    }

    fn granted(fakes: &Fakes, store: &Store) {
        fakes.bus.cast.lock().unwrap().push(shot(Some("t1")));
        consent(&fakes.env(), store).unwrap();
    }

    #[test]
    fn nothing_is_captured_before_the_owner_has_consented() {
        let dir = scratch("none");
        let fakes = Fakes::default();
        let store = Store::in_dir(&dir);
        let error = capture(&fakes.env(), &store).unwrap_err();
        assert!(error.contains("Grant access"));
        assert!(fakes.bus.cast_calls.lock().unwrap().is_empty());
        assert_eq!(status(&fakes.env(), &store)["state"], "needs_consent");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn consent_saves_the_token_and_each_use_renews_it() {
        let dir = scratch("renew");
        let fakes = Fakes::default();
        let store = Store::in_dir(&dir);
        granted(&fakes, &store);
        assert_eq!(status(&fakes.env(), &store)["state"], "ready");
        assert!(ready(&fakes.env(), &store));
        fakes.bus.cast.lock().unwrap().push(shot(Some("t2")));
        assert_eq!(capture(&fakes.env(), &store).unwrap(), vec![1, 2, 3]);
        assert_eq!(store.load().token.as_deref(), Some("t2"));
        assert_eq!(store.load().uses, 1);
        fakes.bus.cast.lock().unwrap().push(shot(None));
        capture(&fakes.env(), &store).unwrap();
        assert_eq!(store.load().token.as_deref(), Some("t2"));
        let calls = fakes.bus.cast_calls.lock().unwrap().clone();
        assert_eq!(
            calls,
            vec![
                (None, true),
                (Some("t1".to_string()), false),
                (Some("t2".to_string()), false)
            ]
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_revoked_token_asks_once_and_never_loops() {
        let dir = scratch("revoked");
        let fakes = Fakes::default();
        let store = Store::in_dir(&dir);
        granted(&fakes, &store);
        fakes.bus.cast.lock().unwrap().push(Err(CastError::Revoked));
        let first = capture(&fakes.env(), &store).unwrap_err();
        assert!(first.contains("revoked or expired"));
        assert_eq!(fakes.bus.notifications.lock().unwrap().len(), 1);
        assert_eq!(status(&fakes.env(), &store)["state"], "revoked");
        assert!(store.load().token.is_none());
        let calls_before = fakes.bus.cast_calls.lock().unwrap().len();
        let second = capture(&fakes.env(), &store).unwrap_err();
        assert!(second.contains("Grant access"));
        assert_eq!(fakes.bus.cast_calls.lock().unwrap().len(), calls_before);
        assert_eq!(fakes.bus.notifications.lock().unwrap().len(), 1);
        assert!(!ready(&fakes.env(), &store));
        fakes.bus.cast.lock().unwrap().push(shot(Some("t9")));
        consent(&fakes.env(), &store).unwrap();
        assert_eq!(status(&fakes.env(), &store)["state"], "ready");
        assert!(!store.load().notified);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn declining_the_dialog_is_reported_and_keeps_nothing() {
        let dir = scratch("declined");
        let fakes = Fakes::default();
        let store = Store::in_dir(&dir);
        fakes
            .bus
            .cast
            .lock()
            .unwrap()
            .push(Err(CastError::Declined));
        assert!(consent(&fakes.env(), &store)
            .unwrap_err()
            .contains("declined"));
        assert_eq!(status(&fakes.env(), &store)["state"], "needs_consent");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_desktop_without_support_says_why() {
        let dir = scratch("unsupported");
        let mut fakes = Fakes::default();
        fakes.bus.cast_support = Err("gstreamer pipewire plugin missing".into());
        let store = Store::in_dir(&dir);
        let status = status(&fakes.env(), &store);
        assert_eq!(status["state"], "unsupported");
        assert!(status["reason"].as_str().unwrap().contains("gstreamer"));
        assert!(consent(&fakes.env(), &store).is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_failure_that_is_not_a_revocation_keeps_the_permission() {
        let dir = scratch("failed");
        let fakes = Fakes::default();
        let store = Store::in_dir(&dir);
        granted(&fakes, &store);
        fakes
            .bus
            .cast
            .lock()
            .unwrap()
            .push(Err(CastError::Failed("no frame".into())));
        assert!(capture(&fakes.env(), &store)
            .unwrap_err()
            .contains("no frame"));
        assert_eq!(status(&fakes.env(), &store)["state"], "ready");
        assert!(fakes.bus.notifications.lock().unwrap().is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn forgetting_removes_the_file_and_the_token_file_is_private() {
        let dir = scratch("forget");
        let fakes = Fakes::default();
        let store = Store::in_dir(&dir);
        granted(&fakes, &store);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(dir.join(FILE)).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        store.forget().unwrap();
        store.forget().unwrap();
        assert_eq!(status(&fakes.env(), &store)["state"], "needs_consent");
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 0);
        let _ = fs::remove_dir_all(&dir);
    }
}
