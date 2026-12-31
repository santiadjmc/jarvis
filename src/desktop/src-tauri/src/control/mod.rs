use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

use crate::pc::Outcome;

pub mod audit;
pub mod commands;
pub mod kill;

use audit::{AuditLog, Draft};
use kill::{now_ms, KillSwitch};

pub const CHANGED: &str = "jarvis://control";
pub const DEFAULT_KILL_ACCELERATOR: &str = "Ctrl+Alt+Shift+Escape";
const KEEP_CALLS: usize = 128;

pub struct ControlState {
    dir: PathBuf,
    cursor: Mutex<Option<u64>>,
    log: Mutex<Option<Arc<AuditLog>>>,
    recent_calls: Mutex<VecDeque<String>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlStatus {
    pub killed: bool,
    pub since: Option<u64>,
    pub source: Option<String>,
    pub device_id: Option<String>,
    pub audit_entries: u64,
}

#[derive(Debug, Clone, Default)]
pub struct CallMeta {
    pub call_id: String,
    pub tool: String,
    pub session_id: Option<String>,
    pub risk: Option<String>,
    pub args: String,
}

impl ControlState {
    pub fn new(dir: PathBuf) -> Self {
        Self {
            dir,
            cursor: Mutex::new(None),
            log: Mutex::new(None),
            recent_calls: Mutex::new(VecDeque::new()),
        }
    }

    pub fn set_device(&self, device_id: &str) {
        let mut log = self.log.lock().unwrap_or_else(|e| e.into_inner());
        if log.as_ref().is_some_and(|l| l.device_id() == device_id) {
            return;
        }
        let opened = Arc::new(AuditLog::open(&self.dir, device_id));
        *self.cursor.lock().unwrap_or_else(|e| e.into_inner()) = read_cursor(opened.path());
        *log = Some(opened);
    }

    pub fn cursor(&self) -> Option<u64> {
        *self.cursor.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn set_cursor(&self, seq: u64) {
        let mut cursor = self.cursor.lock().unwrap_or_else(|e| e.into_inner());
        if cursor.is_some_and(|current| current >= seq) {
            return;
        }
        *cursor = Some(seq);
        if let Some(log) = self.log() {
            let _ = std::fs::create_dir_all(&self.dir);
            let _ = std::fs::write(cursor_path(log.path()), seq.to_string());
        }
    }

    pub fn log(&self) -> Option<Arc<AuditLog>> {
        self.log.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    fn first_audit(&self, call_id: &str) -> bool {
        let mut recent = self.recent_calls.lock().unwrap_or_else(|e| e.into_inner());
        if recent.iter().any(|id| id == call_id) {
            return false;
        }
        recent.push_back(call_id.to_string());
        while recent.len() > KEEP_CALLS {
            recent.pop_front();
        }
        true
    }

    fn record(&self, meta: &CallMeta, started: u64, outcome: &str, summary: String) {
        if !self.first_audit(&meta.call_id) {
            return;
        }
        let Some(log) = self.log() else {
            log::warn!("device action not audited: no device id yet");
            return;
        };
        let draft = Draft {
            ts: started,
            session_id: meta.session_id.clone().unwrap_or_default(),
            tool: meta.tool.clone(),
            risk: meta.risk.clone().unwrap_or_else(|| "unknown".into()),
            outcome: outcome.to_string(),
            duration_ms: now_ms().saturating_sub(started),
            args: meta.args.clone(),
            summary,
        };
        if let Err(error) = log.append(draft) {
            log::warn!("could not write the audit log: {error}");
        }
    }

    pub fn note(&self, tool: &str, args: String, summary: String) {
        let started = now_ms();
        let meta = CallMeta {
            call_id: format!("note-{started}-{}", fastrand::u32(..)),
            tool: tool.to_string(),
            session_id: None,
            risk: Some("R0".into()),
            args,
        };
        self.record(&meta, started, "ok", summary);
    }

    pub fn status(&self, kill: &KillSwitch) -> ControlStatus {
        let info = kill.info();
        let log = self.log();
        ControlStatus {
            killed: kill.is_killed(),
            since: info.as_ref().map(|i| i.since),
            source: info.map(|i| i.source),
            device_id: log.as_ref().map(|l| l.device_id().to_string()),
            audit_entries: log
                .map(|l| l.after(None, usize::MAX).len() as u64)
                .unwrap_or(0),
        }
    }

    pub async fn run_guarded<F>(
        &self,
        kill: &'static KillSwitch,
        meta: CallMeta,
        work: F,
    ) -> Outcome
    where
        F: FnOnce() -> Outcome + Send + 'static,
    {
        let started = now_ms();
        if kill.is_killed() {
            let message = "Device control is switched off on this computer. Resume it from the Control Center or the tray.";
            self.record(&meta, started, "denied", message.to_string());
            return Outcome::fail(message);
        }
        let mut stop = kill.subscribe();
        let task = tokio::task::spawn_blocking(work);
        let (outcome, label) = tokio::select! {
            joined = task => match joined {
                Ok(outcome) => {
                    let label = if outcome.success { "ok" } else { "error" };
                    (outcome, label)
                }
                Err(error) => (Outcome::fail(format!("the action crashed: {error}")), "error"),
            },
            _ = stop.wait_for(|killed| *killed) => (
                Outcome::fail("Stopped by the kill switch before it finished."),
                "killed",
            ),
        };
        let summary = audit::summarize_outcome(
            outcome.success,
            outcome.data.as_ref(),
            outcome.error.as_deref(),
        );
        self.record(&meta, started, label, summary);
        outcome
    }
}

fn cursor_path(log: &std::path::Path) -> PathBuf {
    log.with_extension("cursor")
}

fn read_cursor(log: &std::path::Path) -> Option<u64> {
    std::fs::read_to_string(cursor_path(log))
        .ok()
        .and_then(|text| text.trim().parse().ok())
}

pub fn pull(app: &AppHandle, source: &str) -> bool {
    let changed = kill::global().trigger(source);
    announce(app);
    changed
}

pub fn resume(app: &AppHandle) -> bool {
    let changed = kill::global().resume();
    announce(app);
    changed
}

pub fn announce(app: &AppHandle) {
    let killed = kill::global().is_killed();
    if let Some(state) = app.try_state::<ControlState>() {
        let _ = app.emit(CHANGED, state.status(kill::global()));
    }
    crate::tray::sync_control(app, killed);
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Duration;

    fn leaked() -> &'static KillSwitch {
        Box::leak(Box::new(KillSwitch::new()))
    }

    fn state(name: &str) -> ControlState {
        let dir =
            std::env::temp_dir().join(format!("jarvis-control-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let state = ControlState::new(dir);
        state.set_device("pc-1");
        state
    }

    fn meta(call_id: &str) -> CallMeta {
        CallMeta {
            call_id: call_id.into(),
            tool: "pc_media".into(),
            session_id: Some("s1".into()),
            risk: Some("R1".into()),
            args: audit::summarize_args(&json!({"action": "play"})),
        }
    }

    impl ControlState {
        fn dir(&self) -> &PathBuf {
            &self.dir
        }
    }

    #[tokio::test]
    async fn a_finished_action_is_audited_once() {
        let state = state("once");
        let kill = leaked();
        let first = state
            .run_guarded(kill, meta("c1"), || Outcome::ok(json!({"a": 1})))
            .await;
        assert!(first.success);
        state
            .run_guarded(kill, meta("c1"), || Outcome::ok(json!({"a": 1})))
            .await;
        let entries = state.log().unwrap().after(None, 10);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].outcome, "ok");
        assert_eq!(entries[0].session_id, "s1");
        assert!(state.log().unwrap().verify().ok);
        let _ = std::fs::remove_dir_all(state.dir());
    }

    #[tokio::test]
    async fn a_note_is_chained_like_any_other_entry() {
        let state = state("note");
        state.note("pc_notify_action", "{}".into(), "invoked do".into());
        state.note("pc_notify_action", "{}".into(), "closed".into());
        let entries = state.log().unwrap().after(None, 10);
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].tool, "pc_notify_action");
        assert!(state.log().unwrap().verify().ok);
        let _ = std::fs::remove_dir_all(state.dir());
    }

    #[tokio::test]
    async fn a_failing_action_is_audited_as_an_error() {
        let state = state("error");
        let kill = leaked();
        let outcome = state
            .run_guarded(kill, meta("c1"), || Outcome::fail("no player"))
            .await;
        assert!(!outcome.success);
        assert_eq!(state.log().unwrap().after(None, 10)[0].outcome, "error");
        let _ = std::fs::remove_dir_all(state.dir());
    }

    #[tokio::test]
    async fn nothing_runs_while_the_switch_is_pulled() {
        let state = state("denied");
        let kill = leaked();
        kill.trigger("hotkey");
        let ran = Arc::new(AtomicUsize::new(0));
        let flag = ran.clone();
        let outcome = state
            .run_guarded(kill, meta("c1"), move || {
                flag.fetch_add(1, Ordering::SeqCst);
                Outcome::ok(json!(null))
            })
            .await;
        assert!(!outcome.success);
        assert_eq!(ran.load(Ordering::SeqCst), 0);
        assert_eq!(state.log().unwrap().after(None, 10)[0].outcome, "denied");
        kill.resume();
        let again = state
            .run_guarded(kill, meta("c2"), || Outcome::ok(json!(null)))
            .await;
        assert!(again.success);
        let _ = std::fs::remove_dir_all(state.dir());
    }

    #[tokio::test]
    async fn pulling_the_switch_stops_an_action_in_flight() {
        let state = Arc::new(state("inflight"));
        let kill = leaked();
        let running = state.clone();
        let call = tokio::spawn(async move {
            running
                .run_guarded(kill, meta("c1"), || {
                    std::thread::sleep(Duration::from_secs(5));
                    Outcome::ok(json!(null))
                })
                .await
        });
        tokio::time::sleep(Duration::from_millis(100)).await;
        let started = std::time::Instant::now();
        kill.trigger("hotkey");
        let outcome = call.await.unwrap();
        assert!(started.elapsed() < Duration::from_secs(2));
        assert!(!outcome.success);
        assert_eq!(state.log().unwrap().after(None, 10)[0].outcome, "killed");
        let _ = std::fs::remove_dir_all(state.dir());
    }

    #[tokio::test]
    async fn the_sync_cursor_only_moves_forward_and_survives_a_reopen() {
        let state = state("cursor");
        assert_eq!(state.cursor(), None);
        state.set_cursor(4);
        state.set_cursor(2);
        assert_eq!(state.cursor(), Some(4));
        let reopened = ControlState::new(state.dir().clone());
        reopened.set_device("pc-1");
        assert_eq!(reopened.cursor(), Some(4));
        let _ = std::fs::remove_dir_all(state.dir());
    }

    #[tokio::test]
    async fn without_a_device_id_the_action_still_runs() {
        let state = ControlState::new(std::env::temp_dir().join("jarvis-control-nodevice"));
        let outcome = state
            .run_guarded(leaked(), meta("c1"), || Outcome::ok(json!(1)))
            .await;
        assert!(outcome.success);
    }
}
