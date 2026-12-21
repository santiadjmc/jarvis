use std::collections::HashSet;
use std::fmt;
use std::time::{Duration, Instant};

use serde::Serialize;
use thiserror::Error;

pub const DEFAULT_ACCELERATOR: &str = "Ctrl+Alt+Space";
pub const HOLD_THRESHOLD: Duration = Duration::from_millis(350);

struct KeyDef {
    name: &'static str,
    code: u16,
    accel: &'static str,
}

const fn key(name: &'static str, code: u16, accel: &'static str) -> KeyDef {
    KeyDef { name, code, accel }
}

const KEYS: &[KeyDef] = &[
    key("A", 30, "A"),
    key("B", 48, "B"),
    key("C", 46, "C"),
    key("D", 32, "D"),
    key("E", 18, "E"),
    key("F", 33, "F"),
    key("G", 34, "G"),
    key("H", 35, "H"),
    key("I", 23, "I"),
    key("J", 36, "J"),
    key("K", 37, "K"),
    key("L", 38, "L"),
    key("M", 50, "M"),
    key("N", 49, "N"),
    key("O", 24, "O"),
    key("P", 25, "P"),
    key("Q", 16, "Q"),
    key("R", 19, "R"),
    key("S", 31, "S"),
    key("T", 20, "T"),
    key("U", 22, "U"),
    key("V", 47, "V"),
    key("W", 17, "W"),
    key("X", 45, "X"),
    key("Y", 21, "Y"),
    key("Z", 44, "Z"),
    key("0", 11, "0"),
    key("1", 2, "1"),
    key("2", 3, "2"),
    key("3", 4, "3"),
    key("4", 5, "4"),
    key("5", 6, "5"),
    key("6", 7, "6"),
    key("7", 8, "7"),
    key("8", 9, "8"),
    key("9", 10, "9"),
    key("F1", 59, "F1"),
    key("F2", 60, "F2"),
    key("F3", 61, "F3"),
    key("F4", 62, "F4"),
    key("F5", 63, "F5"),
    key("F6", 64, "F6"),
    key("F7", 65, "F7"),
    key("F8", 66, "F8"),
    key("F9", 67, "F9"),
    key("F10", 68, "F10"),
    key("F11", 87, "F11"),
    key("F12", 88, "F12"),
    key("F13", 183, "F13"),
    key("F14", 184, "F14"),
    key("F15", 185, "F15"),
    key("F16", 186, "F16"),
    key("F17", 187, "F17"),
    key("F18", 188, "F18"),
    key("F19", 189, "F19"),
    key("F20", 190, "F20"),
    key("F21", 191, "F21"),
    key("F22", 192, "F22"),
    key("F23", 193, "F23"),
    key("F24", 194, "F24"),
    key("Space", 57, "Space"),
    key("Enter", 28, "Enter"),
    key("Tab", 15, "Tab"),
    key("Backspace", 14, "Backspace"),
    key("Escape", 1, "Escape"),
    key("Delete", 111, "Delete"),
    key("Insert", 110, "Insert"),
    key("Home", 102, "Home"),
    key("End", 107, "End"),
    key("PageUp", 104, "PageUp"),
    key("PageDown", 109, "PageDown"),
    key("Up", 103, "ArrowUp"),
    key("Down", 108, "ArrowDown"),
    key("Left", 105, "ArrowLeft"),
    key("Right", 106, "ArrowRight"),
    key("Minus", 12, "Minus"),
    key("Equal", 13, "Equal"),
    key("BracketLeft", 26, "BracketLeft"),
    key("BracketRight", 27, "BracketRight"),
    key("Semicolon", 39, "Semicolon"),
    key("Quote", 40, "Quote"),
    key("Backquote", 41, "Backquote"),
    key("Backslash", 43, "Backslash"),
    key("Comma", 51, "Comma"),
    key("Period", 52, "Period"),
    key("Slash", 53, "Slash"),
];

const CTRL_CODES: [u16; 2] = [29, 97];
const SHIFT_CODES: [u16; 2] = [42, 54];
const ALT_CODES: [u16; 2] = [56, 100];
const META_CODES: [u16; 2] = [125, 126];

fn lookup_key(token: &str) -> Option<&'static KeyDef> {
    let lowered = token.to_ascii_lowercase();
    let alias = match lowered.as_str() {
        "esc" => "escape",
        "return" => "enter",
        "del" => "delete",
        "ins" => "insert",
        "pgup" | "pageup" => "pageup",
        "pgdn" | "pagedown" => "pagedown",
        "arrowup" => "up",
        "arrowdown" => "down",
        "arrowleft" => "left",
        "arrowright" => "right",
        "-" => "minus",
        "=" => "equal",
        "," => "comma",
        "." => "period",
        "/" => "slash",
        ";" => "semicolon",
        "'" => "quote",
        "`" => "backquote",
        "\\" => "backslash",
        "[" => "bracketleft",
        "]" => "bracketright",
        other => other,
    };
    KEYS.iter().find(|def| def.name.eq_ignore_ascii_case(alias))
}

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum ChordError {
    #[error("enter a shortcut")]
    Empty,
    #[error("add a key to the shortcut")]
    NoKey,
    #[error("a shortcut can have only one key besides Ctrl, Alt, Shift and Super")]
    MultipleKeys,
    #[error("\"{0}\" is not a key the shortcut can use")]
    UnknownKey(String),
    #[error("add Ctrl, Alt or Super so typing is not affected")]
    NeedsModifier,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Chord {
    pub ctrl: bool,
    pub alt: bool,
    pub shift: bool,
    pub meta: bool,
    key: &'static KeyDef,
}

impl PartialEq for KeyDef {
    fn eq(&self, other: &Self) -> bool {
        self.code == other.code
    }
}

impl Eq for KeyDef {}

impl fmt::Debug for KeyDef {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.name)
    }
}

impl Chord {
    pub fn parse(input: &str) -> Result<Self, ChordError> {
        if input.trim().is_empty() {
            return Err(ChordError::Empty);
        }
        let (mut ctrl, mut alt, mut shift, mut meta) = (false, false, false, false);
        let mut main: Option<&'static KeyDef> = None;
        for raw in input.split('+') {
            let token = raw.trim();
            if token.is_empty() {
                continue;
            }
            match token.to_ascii_lowercase().as_str() {
                "ctrl" | "control" | "commandorcontrol" | "cmdorctrl" => ctrl = true,
                "alt" | "option" | "opt" => alt = true,
                "shift" => shift = true,
                "super" | "meta" | "cmd" | "command" | "win" | "windows" => meta = true,
                _ => {
                    let def = lookup_key(token)
                        .ok_or_else(|| ChordError::UnknownKey(token.to_string()))?;
                    if main.replace(def).is_some() {
                        return Err(ChordError::MultipleKeys);
                    }
                }
            }
        }
        let key = main.ok_or(ChordError::NoKey)?;
        let chord = Self {
            ctrl,
            alt,
            shift,
            meta,
            key,
        };
        if !chord.ctrl && !chord.alt && !chord.meta && !is_function_key(key) {
            return Err(ChordError::NeedsModifier);
        }
        Ok(chord)
    }

    pub fn canonical(&self) -> String {
        let mut parts: Vec<&str> = Vec::with_capacity(5);
        if self.ctrl {
            parts.push("Ctrl");
        }
        if self.alt {
            parts.push("Alt");
        }
        if self.shift {
            parts.push("Shift");
        }
        if self.meta {
            parts.push("Super");
        }
        parts.push(self.key.name);
        parts.join("+")
    }

    pub fn accelerator(&self) -> String {
        let mut parts: Vec<&str> = Vec::with_capacity(5);
        if self.ctrl {
            parts.push("Control");
        }
        if self.alt {
            parts.push("Alt");
        }
        if self.shift {
            parts.push("Shift");
        }
        if self.meta {
            parts.push("Super");
        }
        parts.push(self.key.accel);
        parts.join("+")
    }

    pub fn key_code(&self) -> u16 {
        self.key.code
    }

    fn modifier_groups(&self) -> Vec<[u16; 2]> {
        let mut groups = Vec::new();
        if self.ctrl {
            groups.push(CTRL_CODES);
        }
        if self.alt {
            groups.push(ALT_CODES);
        }
        if self.shift {
            groups.push(SHIFT_CODES);
        }
        if self.meta {
            groups.push(META_CODES);
        }
        groups
    }
}

impl fmt::Display for Chord {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.canonical())
    }
}

fn is_function_key(def: &KeyDef) -> bool {
    def.name.len() > 1
        && def.name.starts_with('F')
        && def.name[1..].chars().all(|c| c.is_ascii_digit())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Severity {
    Blocked,
    Warning,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Conflict {
    pub severity: Severity,
    pub reason: String,
}

struct Reserved {
    chord: &'static str,
    severity: Severity,
    reason: &'static str,
}

const RESERVED: &[Reserved] = &[
    Reserved {
        chord: "Alt+Tab",
        severity: Severity::Blocked,
        reason: "Alt+Tab switches windows.",
    },
    Reserved {
        chord: "Alt+F4",
        severity: Severity::Blocked,
        reason: "Alt+F4 closes the focused window.",
    },
    Reserved {
        chord: "Ctrl+Alt+Delete",
        severity: Severity::Blocked,
        reason: "Ctrl+Alt+Delete is reserved by the system.",
    },
    Reserved {
        chord: "Ctrl+Shift+Escape",
        severity: Severity::Blocked,
        reason: "Ctrl+Shift+Escape opens the task manager.",
    },
    Reserved {
        chord: "Super+L",
        severity: Severity::Blocked,
        reason: "Super+L locks the screen.",
    },
    Reserved {
        chord: "Super+D",
        severity: Severity::Blocked,
        reason: "Super+D shows the desktop.",
    },
    Reserved {
        chord: "Super+Tab",
        severity: Severity::Blocked,
        reason: "Super+Tab opens the task switcher.",
    },
    Reserved {
        chord: "Alt+Escape",
        severity: Severity::Blocked,
        reason: "Alt+Escape cycles windows.",
    },
    Reserved {
        chord: "Ctrl+Escape",
        severity: Severity::Blocked,
        reason: "Ctrl+Escape opens the start menu.",
    },
    Reserved {
        chord: "Super+Space",
        severity: Severity::Warning,
        reason: "Super+Space switches the keyboard layout on most systems.",
    },
    Reserved {
        chord: "Ctrl+Space",
        severity: Severity::Warning,
        reason: "Ctrl+Space is used for completion in editors and for input methods.",
    },
    Reserved {
        chord: "Alt+Space",
        severity: Severity::Warning,
        reason: "Alt+Space opens the window menu on Windows and many Linux desktops.",
    },
    Reserved {
        chord: "Ctrl+Shift+P",
        severity: Severity::Warning,
        reason: "Ctrl+Shift+P opens Presence inside Jarvis.",
    },
    Reserved {
        chord: "Ctrl+K",
        severity: Severity::Warning,
        reason: "Ctrl+K searches chats inside Jarvis.",
    },
    Reserved {
        chord: "Ctrl+N",
        severity: Severity::Warning,
        reason: "Ctrl+N starts a new chat inside Jarvis.",
    },
    Reserved {
        chord: "Ctrl+Shift+Backspace",
        severity: Severity::Warning,
        reason: "Ctrl+Shift+Backspace deletes the current chat inside Jarvis.",
    },
];

const EDITING_LETTERS: &str = "ACFNOPQSTVWXYZ";

pub fn find_conflict(chord: &Chord) -> Option<Conflict> {
    let canonical = chord.canonical();
    if let Some(entry) = RESERVED.iter().find(|entry| entry.chord == canonical) {
        return Some(Conflict {
            severity: entry.severity,
            reason: entry.reason.to_string(),
        });
    }
    let only_ctrl = chord.ctrl && !chord.alt && !chord.shift && !chord.meta;
    if only_ctrl && chord.key.name.len() == 1 && EDITING_LETTERS.contains(chord.key.name) {
        return Some(Conflict {
            severity: Severity::Blocked,
            reason: format!(
                "Ctrl+{} is an editing shortcut in almost every app.",
                chord.key.name
            ),
        });
    }
    if chord.meta && !chord.ctrl && !chord.alt && !chord.shift {
        return Some(Conflict {
            severity: Severity::Warning,
            reason: "Super shortcuts are often taken by the desktop.".into(),
        });
    }
    None
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Validation {
    pub canonical: Option<String>,
    pub error: Option<String>,
    pub conflict: Option<Conflict>,
}

impl Validation {
    pub fn is_usable(&self) -> bool {
        self.canonical.is_some()
            && !matches!(
                self.conflict,
                Some(Conflict {
                    severity: Severity::Blocked,
                    ..
                })
            )
    }
}

pub fn validate(input: &str) -> Validation {
    match Chord::parse(input) {
        Ok(chord) => Validation {
            canonical: Some(chord.canonical()),
            error: None,
            conflict: find_conflict(&chord),
        },
        Err(error) => Validation {
            canonical: None,
            error: Some(error.to_string()),
            conflict: None,
        },
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Phase {
    Down,
    Up,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum PressKind {
    Tap,
    Hold,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HotkeyEvent {
    pub phase: Phase,
    pub held_ms: u64,
    pub kind: Option<PressKind>,
}

#[derive(Debug, Default)]
pub struct HoldTracker {
    pressed_at: Option<Instant>,
}

impl HoldTracker {
    pub fn down(&mut self, now: Instant) -> Option<HotkeyEvent> {
        if self.pressed_at.is_some() {
            return None;
        }
        self.pressed_at = Some(now);
        Some(HotkeyEvent {
            phase: Phase::Down,
            held_ms: 0,
            kind: None,
        })
    }

    pub fn up(&mut self, now: Instant) -> Option<HotkeyEvent> {
        let started = self.pressed_at.take()?;
        let held = now.saturating_duration_since(started);
        Some(HotkeyEvent {
            phase: Phase::Up,
            held_ms: held.as_millis() as u64,
            kind: Some(if held >= HOLD_THRESHOLD {
                PressKind::Hold
            } else {
                PressKind::Tap
            }),
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Edge {
    Pressed,
    Released,
}

#[derive(Debug)]
pub struct ChordMatcher {
    chord: Chord,
    held: HashSet<u16>,
    active: bool,
}

impl ChordMatcher {
    pub fn new(chord: Chord) -> Self {
        Self {
            chord,
            held: HashSet::new(),
            active: false,
        }
    }

    pub fn chord(&self) -> Chord {
        self.chord
    }

    pub fn set_chord(&mut self, chord: Chord) -> Option<Edge> {
        let released = self.active.then_some(Edge::Released);
        self.chord = chord;
        self.active = false;
        released
    }

    pub fn feed(&mut self, code: u16, value: i32) -> Option<Edge> {
        match value {
            1 => {
                self.held.insert(code);
                if !self.active && code == self.chord.key_code() && self.modifiers_exact() {
                    self.active = true;
                    return Some(Edge::Pressed);
                }
                None
            }
            0 => {
                self.held.remove(&code);
                if self.active && !self.still_satisfied() {
                    self.active = false;
                    return Some(Edge::Released);
                }
                None
            }
            _ => None,
        }
    }

    fn down_in(&self, group: &[u16; 2]) -> bool {
        group.iter().any(|code| self.held.contains(code))
    }

    fn modifiers_exact(&self) -> bool {
        let wanted = self.chord.modifier_groups();
        let all = [CTRL_CODES, ALT_CODES, SHIFT_CODES, META_CODES];
        all.iter()
            .all(|group| self.down_in(group) == wanted.contains(group))
    }

    fn still_satisfied(&self) -> bool {
        self.held.contains(&self.chord.key_code())
            && self
                .chord
                .modifier_groups()
                .iter()
                .all(|group| self.down_in(group))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn chord(text: &str) -> Chord {
        Chord::parse(text).expect("valid chord")
    }

    #[test]
    fn parses_and_normalises() {
        assert_eq!(chord("ctrl+alt+space").canonical(), "Ctrl+Alt+Space");
        assert_eq!(chord("Alt+Control+K").canonical(), "Ctrl+Alt+K");
        assert_eq!(chord("Cmd+Shift+j").canonical(), "Shift+Super+J");
        assert_eq!(chord("CommandOrControl+Esc").canonical(), "Ctrl+Escape");
        assert_eq!(chord("F9").canonical(), "F9");
        assert_eq!(chord("Ctrl+Alt+ArrowUp").canonical(), "Ctrl+Alt+Up");
    }

    #[test]
    fn parses_symbol_keys() {
        assert_eq!(chord("Ctrl+Alt+/").canonical(), "Ctrl+Alt+Slash");
        assert_eq!(chord("Ctrl+Alt+,").canonical(), "Ctrl+Alt+Comma");
    }

    #[test]
    fn rejects_bad_input() {
        assert_eq!(Chord::parse("  "), Err(ChordError::Empty));
        assert_eq!(Chord::parse("Ctrl+Alt"), Err(ChordError::NoKey));
        assert_eq!(Chord::parse("Ctrl+A+B"), Err(ChordError::MultipleKeys));
        assert_eq!(
            Chord::parse("Ctrl+Banana"),
            Err(ChordError::UnknownKey("Banana".into()))
        );
        assert_eq!(Chord::parse("A"), Err(ChordError::NeedsModifier));
        assert_eq!(Chord::parse("Shift+A"), Err(ChordError::NeedsModifier));
    }

    #[test]
    fn every_key_round_trips_and_parses_for_the_plugin() {
        use std::str::FromStr;
        for def in KEYS {
            let parsed = chord(&format!("Ctrl+{}", def.name));
            assert_eq!(parsed.key_code(), def.code);
            let accelerator = parsed.accelerator();
            assert!(
                tauri_plugin_global_shortcut::Shortcut::from_str(&accelerator).is_ok(),
                "plugin rejects {accelerator}"
            );
        }
    }

    #[test]
    fn key_codes_are_unique() {
        let mut seen = HashSet::new();
        for def in KEYS {
            assert!(seen.insert(def.code), "duplicate code for {}", def.name);
        }
    }

    #[test]
    fn default_is_usable() {
        let result = validate(DEFAULT_ACCELERATOR);
        assert!(result.is_usable());
        assert_eq!(result.conflict, None);
    }

    #[test]
    fn flags_conflicts() {
        let blocked = validate("Alt+Tab");
        assert!(!blocked.is_usable());
        assert_eq!(blocked.conflict.unwrap().severity, Severity::Blocked);

        let editing = validate("Ctrl+C");
        assert!(!editing.is_usable());

        let warned = validate("Ctrl+Space");
        assert!(warned.is_usable());
        assert_eq!(warned.conflict.unwrap().severity, Severity::Warning);

        let own = validate("Ctrl+K");
        assert!(own.is_usable());
        assert!(own.conflict.unwrap().reason.contains("inside Jarvis"));

        assert!(validate("Super+J").conflict.is_some());
        assert!(validate("Ctrl+Shift+J").conflict.is_none());
    }

    #[test]
    fn invalid_input_reports_the_error() {
        let result = validate("Ctrl+Alt");
        assert!(!result.is_usable());
        assert!(result.error.is_some());
    }

    #[test]
    fn matcher_fires_on_the_chord_and_releases_with_any_part() {
        let mut matcher = ChordMatcher::new(chord("Ctrl+Alt+Space"));
        assert_eq!(matcher.feed(29, 1), None);
        assert_eq!(matcher.feed(56, 1), None);
        assert_eq!(matcher.feed(57, 1), Some(Edge::Pressed));
        assert_eq!(matcher.feed(57, 2), None);
        assert_eq!(matcher.feed(29, 0), Some(Edge::Released));
        assert_eq!(matcher.feed(57, 0), None);
    }

    #[test]
    fn matcher_accepts_right_hand_modifiers() {
        let mut matcher = ChordMatcher::new(chord("Ctrl+Alt+Space"));
        matcher.feed(97, 1);
        matcher.feed(100, 1);
        assert_eq!(matcher.feed(57, 1), Some(Edge::Pressed));
        assert_eq!(matcher.feed(57, 0), Some(Edge::Released));
    }

    #[test]
    fn matcher_ignores_extra_or_missing_modifiers() {
        let mut matcher = ChordMatcher::new(chord("Ctrl+Alt+Space"));
        matcher.feed(29, 1);
        assert_eq!(matcher.feed(57, 1), None);
        matcher.feed(57, 0);
        matcher.feed(56, 1);
        matcher.feed(42, 1);
        assert_eq!(matcher.feed(57, 1), None);
    }

    #[test]
    fn matcher_can_fire_again_after_release() {
        let mut matcher = ChordMatcher::new(chord("Ctrl+Alt+Space"));
        matcher.feed(29, 1);
        matcher.feed(56, 1);
        assert_eq!(matcher.feed(57, 1), Some(Edge::Pressed));
        assert_eq!(matcher.feed(57, 0), Some(Edge::Released));
        assert_eq!(matcher.feed(57, 1), Some(Edge::Pressed));
    }

    #[test]
    fn rebinding_releases_an_active_press_and_uses_the_new_chord() {
        let mut matcher = ChordMatcher::new(chord("Ctrl+Alt+Space"));
        matcher.feed(29, 1);
        matcher.feed(56, 1);
        matcher.feed(57, 1);
        assert_eq!(matcher.set_chord(chord("Ctrl+Alt+J")), Some(Edge::Released));
        assert_eq!(matcher.feed(36, 1), Some(Edge::Pressed));
        assert_eq!(matcher.set_chord(chord("Ctrl+Alt+K")), Some(Edge::Released));
        assert_eq!(matcher.set_chord(chord("Ctrl+Alt+L")), None);
    }

    #[test]
    fn hold_tracker_separates_taps_from_holds() {
        let start = Instant::now();
        let mut tracker = HoldTracker::default();
        assert_eq!(tracker.up(start), None);
        let down = tracker.down(start).unwrap();
        assert_eq!(down.phase, Phase::Down);
        assert_eq!(tracker.down(start), None);
        let tap = tracker.up(start + Duration::from_millis(120)).unwrap();
        assert_eq!(tap.kind, Some(PressKind::Tap));
        assert_eq!(tap.held_ms, 120);

        tracker.down(start);
        let hold = tracker.up(start + Duration::from_millis(900)).unwrap();
        assert_eq!(hold.kind, Some(PressKind::Hold));
        assert_eq!(hold.held_ms, 900);
    }
}
