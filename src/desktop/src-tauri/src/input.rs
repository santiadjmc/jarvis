use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;

use crate::hotkey::{Chord, ChordMatcher, Edge, HoldTracker, HotkeyEvent};

pub type Emit = Arc<dyn Fn(HotkeyEvent) + Send + Sync>;

pub struct Shared {
    matcher: Mutex<ChordMatcher>,
    tracker: Mutex<HoldTracker>,
    emit: Emit,
}

impl Shared {
    pub fn new(chord: Chord, emit: Emit) -> Arc<Self> {
        Arc::new(Self {
            matcher: Mutex::new(ChordMatcher::new(chord)),
            tracker: Mutex::new(HoldTracker::default()),
            emit,
        })
    }

    pub fn edge(&self, edge: Edge, now: Instant) {
        let event = {
            let mut tracker = self.tracker.lock().unwrap_or_else(|e| e.into_inner());
            match edge {
                Edge::Pressed => tracker.down(now),
                Edge::Released => tracker.up(now),
            }
        };
        if let Some(event) = event {
            (self.emit)(event);
        }
    }

    pub fn feed(&self, code: u16, value: i32, now: Instant) {
        let edge = self
            .matcher
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .feed(code, value);
        if let Some(edge) = edge {
            self.edge(edge, now);
        }
    }

    pub fn rebind(&self, chord: Chord, now: Instant) {
        let edge = self
            .matcher
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .set_chord(chord);
        if let Some(edge) = edge {
            self.edge(edge, now);
        }
    }

    pub fn chord(&self) -> Chord {
        self.matcher
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .chord()
    }
}

pub enum Poll {
    Events(Vec<(u16, i32)>),
    Idle,
    Gone,
}

pub trait KeySource: Send {
    fn poll(&mut self, timeout: Duration) -> Poll;
}

pub fn pump(source: &mut dyn KeySource, shared: &Shared, stop: &AtomicBool) {
    let mut down: HashSet<u16> = HashSet::new();
    while !stop.load(Ordering::Relaxed) {
        match source.poll(Duration::from_millis(100)) {
            Poll::Idle => {}
            Poll::Gone => break,
            Poll::Events(events) => {
                for (code, value) in events {
                    match value {
                        1 => {
                            down.insert(code);
                        }
                        0 => {
                            down.remove(&code);
                        }
                        _ => {}
                    }
                    shared.feed(code, value, Instant::now());
                }
            }
        }
    }
    for code in down {
        shared.feed(code, 0, Instant::now());
    }
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProbeOutcome {
    Readable,
    Denied,
    Skipped,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Access {
    Granted,
    Denied,
    NoDevices,
    NotApplicable,
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn classify_probe(outcomes: &[ProbeOutcome]) -> Access {
    if outcomes.contains(&ProbeOutcome::Readable) {
        Access::Granted
    } else if outcomes.contains(&ProbeOutcome::Denied) {
        Access::Denied
    } else {
        Access::NoDevices
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Session {
    X11,
    Wayland,
    Unknown,
    Native,
}

pub fn detect_session(
    session_type: Option<&str>,
    wayland_display: Option<&str>,
    display: Option<&str>,
) -> Session {
    let typed = session_type.map(str::to_ascii_lowercase);
    match typed.as_deref() {
        Some("wayland") => return Session::Wayland,
        Some("x11") => return Session::X11,
        _ => {}
    }
    if wayland_display.is_some_and(|value| !value.is_empty()) {
        Session::Wayland
    } else if display.is_some_and(|value| !value.is_empty()) {
        Session::X11
    } else {
        Session::Unknown
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Backend {
    Evdev,
    Plugin,
    None,
}

pub fn choose_backend(linux: bool, access: Access, session: Session) -> Backend {
    if !linux {
        return Backend::Plugin;
    }
    match (access, session) {
        (Access::Granted, _) => Backend::Evdev,
        (_, Session::X11) => Backend::Plugin,
        _ => Backend::None,
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Guidance {
    pub summary: String,
    pub steps: Vec<String>,
    pub commands: Vec<String>,
}

pub const UDEV_RULE_PATH: &str = "/etc/udev/rules.d/70-jarvis-input.rules";

pub fn permission_guidance(access: Access, backend: Backend, session: Session) -> Option<Guidance> {
    let needs_fix = matches!(access, Access::Denied | Access::NoDevices);
    if !needs_fix {
        return None;
    }
    let summary = match (backend, access) {
        (Backend::Plugin, Access::Denied) => {
            "Jarvis cannot read /dev/input, so the shortcut uses the X11 fallback. Give your user access to the input group to make it work everywhere, including Wayland."
        }
        (Backend::Plugin, _) => {
            "No keyboard devices were found in /dev/input, so the shortcut uses the X11 fallback."
        }
        (_, Access::Denied) => {
            "Jarvis cannot read /dev/input, and the shortcut cannot work on Wayland without it."
        }
        _ => {
            if session == Session::Wayland {
                "No keyboard devices were found in /dev/input, so the global shortcut is off."
            } else {
                "The global shortcut needs either an X11 session or access to /dev/input."
            }
        }
    };
    Some(Guidance {
        summary: summary.into(),
        steps: vec![
            "Run these commands once in a terminal.".into(),
            "Log out and back in so the new group applies.".into(),
            "Reopen Jarvis. The shortcut switches to the input devices by itself.".into(),
        ],
        commands: vec![
            "sudo usermod -aG input \"$USER\"".into(),
            format!(
                "echo 'KERNEL==\"event*\", SUBSYSTEM==\"input\", GROUP=\"input\", MODE=\"0660\"' | sudo tee {UDEV_RULE_PATH}"
            ),
            "sudo udevadm control --reload-rules && sudo udevadm trigger".into(),
        ],
    })
}

#[cfg(target_os = "linux")]
pub mod evdev_backend {
    use std::os::fd::AsRawFd;
    use std::path::{Path, PathBuf};
    use std::thread;

    use evdev::{Device, EventType, Key};

    use super::*;

    const INPUT_DIR: &str = "/dev/input";

    struct EvdevSource {
        device: Device,
    }

    impl KeySource for EvdevSource {
        fn poll(&mut self, timeout: Duration) -> Poll {
            let mut pfd = libc::pollfd {
                fd: self.device.as_raw_fd(),
                events: libc::POLLIN,
                revents: 0,
            };
            let millis = timeout.as_millis().min(i32::MAX as u128) as i32;
            let ready = unsafe { libc::poll(&mut pfd, 1, millis) };
            if ready == 0 {
                return Poll::Idle;
            }
            if ready < 0 {
                return if std::io::Error::last_os_error().kind() == std::io::ErrorKind::Interrupted
                {
                    Poll::Idle
                } else {
                    Poll::Gone
                };
            }
            if pfd.revents & (libc::POLLERR | libc::POLLHUP | libc::POLLNVAL) != 0 {
                return Poll::Gone;
            }
            match self.device.fetch_events() {
                Ok(events) => {
                    let keys: Vec<(u16, i32)> = events
                        .filter(|event| event.event_type() == EventType::KEY)
                        .map(|event| (event.code(), event.value()))
                        .collect();
                    Poll::Events(keys)
                }
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => Poll::Idle,
                Err(_) => Poll::Gone,
            }
        }
    }

    fn is_keyboard(device: &Device) -> bool {
        device.supported_keys().is_some_and(|keys| {
            keys.contains(Key::KEY_SPACE)
                && keys.contains(Key::KEY_A)
                && keys.contains(Key::KEY_LEFTCTRL)
        })
    }

    fn event_nodes(dir: &Path) -> Vec<PathBuf> {
        let Ok(entries) = std::fs::read_dir(dir) else {
            return Vec::new();
        };
        let mut paths: Vec<PathBuf> = entries
            .flatten()
            .map(|entry| entry.path())
            .filter(|path| {
                path.file_name()
                    .and_then(|name| name.to_str())
                    .is_some_and(|name| name.starts_with("event"))
            })
            .collect();
        paths.sort();
        paths
    }

    pub fn probe() -> Access {
        probe_dir(Path::new(INPUT_DIR))
    }

    pub fn probe_dir(dir: &Path) -> Access {
        let outcomes: Vec<ProbeOutcome> = event_nodes(dir)
            .iter()
            .map(|path| match Device::open(path) {
                Ok(device) if is_keyboard(&device) => ProbeOutcome::Readable,
                Ok(_) => ProbeOutcome::Skipped,
                Err(error) if error.kind() == std::io::ErrorKind::PermissionDenied => {
                    ProbeOutcome::Denied
                }
                Err(_) => ProbeOutcome::Skipped,
            })
            .collect();
        classify_probe(&outcomes)
    }

    pub struct Listener {
        stop: Arc<AtomicBool>,
    }

    impl Drop for Listener {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::Relaxed);
        }
    }

    pub fn start(shared: Arc<Shared>) -> Listener {
        let stop = Arc::new(AtomicBool::new(false));
        let flag = stop.clone();
        let _ = thread::Builder::new()
            .name("hotkey-scan".into())
            .spawn(move || scan(shared, flag));
        Listener { stop }
    }

    fn scan(shared: Arc<Shared>, stop: Arc<AtomicBool>) {
        let open: Arc<Mutex<HashSet<PathBuf>>> = Arc::new(Mutex::new(HashSet::new()));
        let mut skipped: HashSet<PathBuf> = HashSet::new();
        let mut tick = 0u32;
        while !stop.load(Ordering::Relaxed) {
            if tick.is_multiple_of(15) {
                skipped.clear();
            }
            tick = tick.wrapping_add(1);
            for path in event_nodes(Path::new(INPUT_DIR)) {
                if skipped.contains(&path)
                    || open
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .contains(&path)
                {
                    continue;
                }
                match Device::open(&path) {
                    Ok(device) if is_keyboard(&device) => {
                        open.lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .insert(path.clone());
                        let shared = shared.clone();
                        let stop = stop.clone();
                        let registry = open.clone();
                        let owned = path.clone();
                        let spawned =
                            thread::Builder::new()
                                .name("hotkey-dev".into())
                                .spawn(move || {
                                    let mut source = EvdevSource { device };
                                    pump(&mut source, &shared, &stop);
                                    registry
                                        .lock()
                                        .unwrap_or_else(|e| e.into_inner())
                                        .remove(&owned);
                                });
                        if spawned.is_err() {
                            open.lock().unwrap_or_else(|e| e.into_inner()).remove(&path);
                        }
                    }
                    _ => {
                        skipped.insert(path);
                    }
                }
            }
            for _ in 0..20 {
                if stop.load(Ordering::Relaxed) {
                    return;
                }
                thread::sleep(Duration::from_millis(100));
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn probing_a_missing_directory_finds_no_devices() {
            assert_eq!(
                probe_dir(Path::new("/definitely/not/here")),
                Access::NoDevices
            );
        }

        #[test]
        fn probing_ignores_files_that_are_not_event_nodes() {
            let dir = std::env::temp_dir().join(format!("jarvis-input-{}", std::process::id()));
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join("mouse0"), b"").unwrap();
            std::fs::write(dir.join("event0"), b"not a device").unwrap();
            assert_eq!(probe_dir(&dir), Access::NoDevices);
            std::fs::remove_dir_all(&dir).unwrap();
        }

        #[test]
        fn evdev_codes_match_the_chord_table() {
            let table = [
                ("Space", Key::KEY_SPACE),
                ("A", Key::KEY_A),
                ("Z", Key::KEY_Z),
                ("0", Key::KEY_0),
                ("1", Key::KEY_1),
                ("F1", Key::KEY_F1),
                ("F11", Key::KEY_F11),
                ("F13", Key::KEY_F13),
                ("F24", Key::KEY_F24),
                ("Enter", Key::KEY_ENTER),
                ("Tab", Key::KEY_TAB),
                ("Escape", Key::KEY_ESC),
                ("Up", Key::KEY_UP),
                ("PageDown", Key::KEY_PAGEDOWN),
                ("Backquote", Key::KEY_GRAVE),
                ("Slash", Key::KEY_SLASH),
                ("BracketLeft", Key::KEY_LEFTBRACE),
                ("Quote", Key::KEY_APOSTROPHE),
            ];
            for (name, key) in table {
                let chord = Chord::parse(&format!("Ctrl+{name}")).unwrap();
                assert_eq!(chord.key_code(), key.code(), "{name}");
            }
            assert_eq!(Key::KEY_LEFTCTRL.code(), 29);
            assert_eq!(Key::KEY_RIGHTCTRL.code(), 97);
            assert_eq!(Key::KEY_LEFTSHIFT.code(), 42);
            assert_eq!(Key::KEY_RIGHTSHIFT.code(), 54);
            assert_eq!(Key::KEY_LEFTALT.code(), 56);
            assert_eq!(Key::KEY_RIGHTALT.code(), 100);
            assert_eq!(Key::KEY_LEFTMETA.code(), 125);
            assert_eq!(Key::KEY_RIGHTMETA.code(), 126);
        }
    }
}

#[cfg(test)]
mod tests {
    use std::collections::VecDeque;

    use super::*;
    use crate::hotkey::{Phase, PressKind};

    struct Scripted {
        steps: VecDeque<Poll>,
        stop: Option<Arc<AtomicBool>>,
    }

    impl KeySource for Scripted {
        fn poll(&mut self, _timeout: Duration) -> Poll {
            match self.steps.pop_front() {
                Some(step) => step,
                None => {
                    if let Some(stop) = &self.stop {
                        stop.store(true, Ordering::Relaxed);
                    }
                    Poll::Idle
                }
            }
        }
    }

    fn recorder() -> (Emit, Arc<Mutex<Vec<HotkeyEvent>>>) {
        let log = Arc::new(Mutex::new(Vec::new()));
        let sink = log.clone();
        let emit: Emit = Arc::new(move |event| sink.lock().unwrap().push(event));
        (emit, log)
    }

    fn chord() -> Chord {
        Chord::parse("Ctrl+Alt+Space").unwrap()
    }

    #[test]
    fn a_mocked_keyboard_produces_down_and_up_events() {
        let (emit, log) = recorder();
        let shared = Shared::new(chord(), emit);
        let stop = Arc::new(AtomicBool::new(false));
        let mut source = Scripted {
            steps: VecDeque::from([
                Poll::Events(vec![(29, 1), (56, 1)]),
                Poll::Events(vec![(57, 1)]),
                Poll::Events(vec![(57, 2)]),
                Poll::Events(vec![(57, 0), (56, 0), (29, 0)]),
            ]),
            stop: Some(stop.clone()),
        };
        pump(&mut source, &shared, &stop);
        let events = log.lock().unwrap();
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].phase, Phase::Down);
        assert_eq!(events[1].phase, Phase::Up);
        assert_eq!(events[1].kind, Some(PressKind::Tap));
    }

    #[test]
    fn unplugging_a_keyboard_mid_hold_releases_the_chord() {
        let (emit, log) = recorder();
        let shared = Shared::new(chord(), emit);
        let stop = AtomicBool::new(false);
        let mut source = Scripted {
            steps: VecDeque::from([
                Poll::Events(vec![(29, 1), (56, 1), (57, 1)]),
                Poll::Idle,
                Poll::Gone,
            ]),
            stop: None,
        };
        pump(&mut source, &shared, &stop);
        let events = log.lock().unwrap();
        assert_eq!(events.len(), 2);
        assert_eq!(events[1].phase, Phase::Up);
    }

    #[test]
    fn other_keys_do_not_trigger() {
        let (emit, log) = recorder();
        let shared = Shared::new(chord(), emit);
        let stop = Arc::new(AtomicBool::new(false));
        let mut source = Scripted {
            steps: VecDeque::from([Poll::Events(vec![(57, 1), (57, 0), (30, 1), (30, 0)])]),
            stop: Some(stop.clone()),
        };
        pump(&mut source, &shared, &stop);
        assert!(log.lock().unwrap().is_empty());
    }

    #[test]
    fn rebinding_while_held_emits_the_release_and_follows_the_new_chord() {
        let (emit, log) = recorder();
        let shared = Shared::new(chord(), emit);
        let start = Instant::now();
        for (code, value) in [(29, 1), (56, 1), (57, 1)] {
            shared.feed(code, value, start);
        }
        shared.rebind(Chord::parse("Ctrl+Alt+J").unwrap(), start);
        assert_eq!(shared.chord().canonical(), "Ctrl+Alt+J");
        shared.feed(57, 0, start);
        shared.feed(36, 1, start);
        shared.feed(36, 0, start + Duration::from_millis(600));
        let events = log.lock().unwrap();
        let phases: Vec<Phase> = events.iter().map(|event| event.phase).collect();
        assert_eq!(phases, [Phase::Down, Phase::Up, Phase::Down, Phase::Up]);
        assert_eq!(events[3].kind, Some(PressKind::Hold));
    }

    #[test]
    fn modifiers_and_key_can_come_from_different_keyboards() {
        let (emit, log) = recorder();
        let shared = Shared::new(chord(), emit);
        let now = Instant::now();
        shared.feed(29, 1, now);
        shared.feed(56, 1, now);
        shared.feed(57, 1, now);
        shared.feed(57, 0, now + Duration::from_millis(80));
        let events = log.lock().unwrap();
        assert_eq!(events.len(), 2);
        assert_eq!(events[1].held_ms, 80);
    }

    #[test]
    fn probe_classification() {
        use ProbeOutcome::*;
        assert_eq!(classify_probe(&[]), Access::NoDevices);
        assert_eq!(classify_probe(&[Skipped, Skipped]), Access::NoDevices);
        assert_eq!(classify_probe(&[Denied, Skipped]), Access::Denied);
        assert_eq!(classify_probe(&[Denied, Readable]), Access::Granted);
    }

    #[test]
    fn session_detection() {
        assert_eq!(
            detect_session(Some("wayland"), None, Some(":0")),
            Session::Wayland
        );
        assert_eq!(
            detect_session(Some("X11"), Some("wayland-0"), None),
            Session::X11
        );
        assert_eq!(
            detect_session(None, Some("wayland-0"), Some(":0")),
            Session::Wayland
        );
        assert_eq!(detect_session(None, None, Some(":99")), Session::X11);
        assert_eq!(
            detect_session(Some("tty"), Some(""), Some("")),
            Session::Unknown
        );
    }

    #[test]
    fn backend_selection_falls_back_by_session() {
        assert_eq!(
            choose_backend(true, Access::Granted, Session::Wayland),
            Backend::Evdev
        );
        assert_eq!(
            choose_backend(true, Access::Denied, Session::X11),
            Backend::Plugin
        );
        assert_eq!(
            choose_backend(true, Access::NoDevices, Session::X11),
            Backend::Plugin
        );
        assert_eq!(
            choose_backend(true, Access::Denied, Session::Wayland),
            Backend::None
        );
        assert_eq!(
            choose_backend(true, Access::Denied, Session::Unknown),
            Backend::None
        );
        assert_eq!(
            choose_backend(false, Access::NotApplicable, Session::Native),
            Backend::Plugin
        );
    }

    #[test]
    fn guidance_gives_the_exact_fix_only_when_needed() {
        assert_eq!(
            permission_guidance(Access::Granted, Backend::Evdev, Session::Wayland),
            None
        );
        assert_eq!(
            permission_guidance(Access::NotApplicable, Backend::Plugin, Session::Native),
            None
        );
        let denied = permission_guidance(Access::Denied, Backend::None, Session::Wayland).unwrap();
        assert_eq!(denied.commands[0], "sudo usermod -aG input \"$USER\"");
        assert!(denied.commands[1].contains(UDEV_RULE_PATH));
        assert!(denied.summary.contains("Wayland"));
        let fallback = permission_guidance(Access::Denied, Backend::Plugin, Session::X11).unwrap();
        assert!(fallback.summary.contains("X11 fallback"));
    }
}
