use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::json;
use tauri::{AppHandle, Manager};

use crate::connection::LinkState;
use crate::state::AppState;
use crate::{overlay, settings, shell};

pub const IDLE_AFTER_MS: u64 = 120_000;
pub const REFRESH: Duration = Duration::from_secs(60);
const POLL: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum State {
    Active,
    Idle,
}

impl State {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Idle => "idle",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Snapshot {
    pub focused: bool,
    pub idle_ms: Option<u64>,
    pub dnd: bool,
}

pub fn classify(snapshot: &Snapshot) -> State {
    match snapshot.idle_ms {
        Some(idle) if idle >= IDLE_AFTER_MS => State::Idle,
        _ => State::Active,
    }
}

pub fn uuid_v4() -> String {
    let mut bytes = [0u8; 16];
    for byte in &mut bytes {
        *byte = fastrand::u8(..);
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex: Vec<String> = bytes.iter().map(|b| format!("{b:02x}")).collect();
    format!(
        "{}-{}-{}-{}-{}",
        hex[0..4].concat(),
        hex[4..6].concat(),
        hex[6..8].concat(),
        hex[8..10].concat(),
        hex[10..16].concat()
    )
}

pub fn frame(snapshot: &Snapshot, id: &str) -> String {
    json!({
        "type": "device_presence",
        "id": id,
        "state": classify(snapshot).as_str(),
        "focused": snapshot.focused,
        "idleMs": snapshot.idle_ms.unwrap_or(0),
        "dnd": snapshot.dnd,
        "screenOn": true,
    })
    .to_string()
}

#[derive(Debug, Default)]
pub struct Tracker {
    last: Option<(State, bool, bool)>,
    sent_at: Option<Instant>,
}

impl Tracker {
    pub fn due(&mut self, snapshot: &Snapshot, now: Instant) -> bool {
        let key = (classify(snapshot), snapshot.focused, snapshot.dnd);
        let changed = self.last != Some(key);
        let stale = self
            .sent_at
            .is_none_or(|at| now.saturating_duration_since(at) >= REFRESH);
        if changed || stale {
            self.last = Some(key);
            self.sent_at = Some(now);
            true
        } else {
            false
        }
    }

    pub fn reset(&mut self) {
        self.last = None;
        self.sent_at = None;
    }
}

#[cfg(target_os = "windows")]
pub fn idle_ms() -> Option<u64> {
    #[repr(C)]
    struct LastInputInfo {
        size: u32,
        time: u32,
    }
    #[link(name = "user32")]
    extern "system" {
        fn GetLastInputInfo(info: *mut LastInputInfo) -> i32;
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn GetTickCount() -> u32;
    }
    let mut info = LastInputInfo {
        size: std::mem::size_of::<LastInputInfo>() as u32,
        time: 0,
    };
    let ok = unsafe { GetLastInputInfo(&mut info) };
    if ok == 0 {
        return None;
    }
    let now = unsafe { GetTickCount() };
    Some(u64::from(now.wrapping_sub(info.time)))
}

#[cfg(target_os = "macos")]
pub fn idle_ms() -> Option<u64> {
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGEventSourceSecondsSinceLastEventType(state: i32, event_type: u32) -> f64;
    }
    let seconds = unsafe { CGEventSourceSecondsSinceLastEventType(0, u32::MAX) };
    if seconds.is_finite() && seconds >= 0.0 {
        Some((seconds * 1000.0) as u64)
    } else {
        None
    }
}

#[cfg(target_os = "linux")]
pub fn idle_ms() -> Option<u64> {
    let connection = zbus::blocking::Connection::session().ok()?;
    let reply = connection
        .call_method(
            Some("org.gnome.Mutter.IdleMonitor"),
            "/org/gnome/Mutter/IdleMonitor/Core",
            Some("org.gnome.Mutter.IdleMonitor"),
            "GetIdletime",
            &(),
        )
        .ok()?;
    reply.body().deserialize::<u64>().ok()
}

#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
pub fn idle_ms() -> Option<u64> {
    None
}

fn window_focused(app: &AppHandle) -> bool {
    let main = app.get_webview_window(shell::MAIN).is_some_and(|window| {
        window.is_focused().unwrap_or(false)
            && window.is_visible().unwrap_or(false)
            && !window.is_minimized().unwrap_or(false)
    });
    let overlay = app
        .get_webview_window(overlay::LABEL)
        .is_some_and(|window| window.is_focused().unwrap_or(false));
    main || overlay
}

fn snapshot(app: &AppHandle) -> Snapshot {
    Snapshot {
        focused: window_focused(app),
        idle_ms: idle_ms(),
        dnd: settings::load(app).notifications_paused,
    }
}

fn tick(app: &AppHandle, tracker: &Mutex<Tracker>) {
    let state = app.state::<AppState>();
    let guard = state.connection.lock().unwrap_or_else(|e| e.into_inner());
    let Some(handle) = guard.as_ref() else {
        tracker.lock().unwrap_or_else(|e| e.into_inner()).reset();
        return;
    };
    if handle.status().state != LinkState::Open {
        tracker.lock().unwrap_or_else(|e| e.into_inner()).reset();
        return;
    }
    let snapshot = snapshot(app);
    let due = tracker
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .due(&snapshot, Instant::now());
    if due {
        let _ = handle.send_text(frame(&snapshot, &uuid_v4()));
    }
}

pub fn start(app: &AppHandle) {
    let app = app.clone();
    let spawned = std::thread::Builder::new()
        .name("presence".into())
        .spawn(move || {
            let tracker = Mutex::new(Tracker::default());
            loop {
                std::thread::sleep(POLL);
                tick(&app, &tracker);
            }
        });
    if let Err(error) = spawned {
        log::warn!("could not start the presence reporter: {error}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn snap(focused: bool, idle: Option<u64>, dnd: bool) -> Snapshot {
        Snapshot {
            focused,
            idle_ms: idle,
            dnd,
        }
    }

    #[test]
    fn a_recent_input_is_active_and_a_long_pause_is_idle() {
        assert_eq!(classify(&snap(true, Some(1_000), false)), State::Active);
        assert_eq!(classify(&snap(false, Some(119_999), false)), State::Active);
        assert_eq!(
            classify(&snap(true, Some(IDLE_AFTER_MS), false)),
            State::Idle
        );
        assert_eq!(classify(&snap(false, None, false)), State::Active);
    }

    #[test]
    fn the_frame_matches_the_protocol() {
        let value: serde_json::Value =
            serde_json::from_str(&frame(&snap(true, Some(4_200), true), "abc")).unwrap();
        assert_eq!(value["type"], "device_presence");
        assert_eq!(value["id"], "abc");
        assert_eq!(value["state"], "active");
        assert_eq!(value["focused"], true);
        assert_eq!(value["idleMs"], 4_200);
        assert_eq!(value["dnd"], true);
        assert_eq!(value["screenOn"], true);
        let idle: serde_json::Value =
            serde_json::from_str(&frame(&snap(false, Some(300_000), false), "x")).unwrap();
        assert_eq!(idle["state"], "idle");
        let unknown: serde_json::Value =
            serde_json::from_str(&frame(&snap(false, None, false), "x")).unwrap();
        assert_eq!(unknown["idleMs"], 0);
    }

    #[test]
    fn ids_are_valid_version_four_uuids() {
        for _ in 0..50 {
            let id = uuid_v4();
            let parts: Vec<&str> = id.split('-').collect();
            assert_eq!(
                parts.iter().map(|p| p.len()).collect::<Vec<_>>(),
                [8, 4, 4, 4, 12]
            );
            assert!(parts[2].starts_with('4'));
            assert!(matches!(
                parts[3].chars().next(),
                Some('8' | '9' | 'a' | 'b')
            ));
            assert!(id.chars().all(|c| c == '-' || c.is_ascii_hexdigit()));
        }
        assert_ne!(uuid_v4(), uuid_v4());
    }

    #[test]
    fn presence_is_sent_on_change_and_refreshed_every_minute() {
        let mut tracker = Tracker::default();
        let start = Instant::now();
        let focused = snap(true, Some(1_000), false);
        assert!(tracker.due(&focused, start));
        assert!(!tracker.due(
            &snap(true, Some(9_000), false),
            start + Duration::from_secs(5)
        ));
        assert!(tracker.due(
            &snap(false, Some(9_000), false),
            start + Duration::from_secs(10)
        ));
        assert!(tracker.due(
            &snap(false, Some(9_000), true),
            start + Duration::from_secs(15)
        ));
        assert!(tracker.due(
            &snap(false, Some(500_000), true),
            start + Duration::from_secs(20)
        ));
        assert!(!tracker.due(
            &snap(false, Some(500_000), true),
            start + Duration::from_secs(30)
        ));
        assert!(tracker.due(
            &snap(false, Some(500_000), true),
            start + Duration::from_secs(81)
        ));
    }

    #[test]
    fn a_new_connection_gets_a_fresh_report() {
        let mut tracker = Tracker::default();
        let now = Instant::now();
        let s = snap(true, Some(0), false);
        assert!(tracker.due(&s, now));
        assert!(!tracker.due(&s, now));
        tracker.reset();
        assert!(tracker.due(&s, now));
    }
}
