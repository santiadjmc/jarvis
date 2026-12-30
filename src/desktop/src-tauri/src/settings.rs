use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::AppHandle;
use tauri_plugin_store::StoreExt;

use crate::hotkey::{self, DEFAULT_ACCELERATOR};

const FILE: &str = "desktop.json";
const SETTINGS: &str = "settings";
const POSITIONS: &str = "overlayPositions";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DesktopSettings {
    pub hotkey: String,
    pub kill_hotkey: String,
    pub overlay_blur_hide: bool,
    pub close_to_tray: bool,
    pub start_minimized: bool,
    pub notifications_paused: bool,
}

impl Default for DesktopSettings {
    fn default() -> Self {
        Self {
            hotkey: DEFAULT_ACCELERATOR.into(),
            kill_hotkey: crate::control::DEFAULT_KILL_ACCELERATOR.into(),
            overlay_blur_hide: true,
            close_to_tray: false,
            start_minimized: false,
            notifications_paused: false,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsPatch {
    pub overlay_blur_hide: Option<bool>,
    pub close_to_tray: Option<bool>,
    pub start_minimized: Option<bool>,
    pub notifications_paused: Option<bool>,
}

impl DesktopSettings {
    pub fn sanitised(mut self) -> Self {
        match hotkey::Chord::parse(&self.hotkey) {
            Ok(chord) if hotkey::validate(&self.hotkey).is_usable() => {
                self.hotkey = chord.canonical();
            }
            _ => self.hotkey = DEFAULT_ACCELERATOR.into(),
        }
        match hotkey::Chord::parse(&self.kill_hotkey) {
            Ok(chord) if hotkey::validate(&self.kill_hotkey).is_usable() => {
                self.kill_hotkey = chord.canonical();
            }
            _ => self.kill_hotkey = crate::control::DEFAULT_KILL_ACCELERATOR.into(),
        }
        self
    }

    pub fn apply(&mut self, patch: &SettingsPatch) {
        if let Some(value) = patch.overlay_blur_hide {
            self.overlay_blur_hide = value;
        }
        if let Some(value) = patch.close_to_tray {
            self.close_to_tray = value;
        }
        if let Some(value) = patch.start_minimized {
            self.start_minimized = value;
        }
        if let Some(value) = patch.notifications_paused {
            self.notifications_paused = value;
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloseAction {
    Quit,
    HideToTray,
}

pub fn close_action(
    settings: &DesktopSettings,
    tray_available: bool,
    quitting: bool,
) -> CloseAction {
    if settings.close_to_tray && tray_available && !quitting {
        CloseAction::HideToTray
    } else {
        CloseAction::Quit
    }
}

pub fn starts_hidden(settings: &DesktopSettings, tray_available: bool) -> bool {
    settings.start_minimized && tray_available
}

pub fn parse(value: Option<Value>) -> DesktopSettings {
    value
        .and_then(|raw| serde_json::from_value::<DesktopSettings>(raw).ok())
        .unwrap_or_default()
        .sanitised()
}

pub fn load(app: &AppHandle) -> DesktopSettings {
    app.store(FILE)
        .ok()
        .and_then(|store| store.get(SETTINGS))
        .map_or_else(DesktopSettings::default, |raw| parse(Some(raw)))
}

pub fn save(app: &AppHandle, settings: &DesktopSettings) -> Result<(), tauri_plugin_store::Error> {
    let store = app.store(FILE)?;
    store.set(SETTINGS, json!(settings));
    store.save()
}

pub fn load_positions(app: &AppHandle) -> HashMap<String, (i32, i32)> {
    app.store(FILE)
        .ok()
        .and_then(|store| store.get(POSITIONS))
        .and_then(|raw| serde_json::from_value(raw).ok())
        .unwrap_or_default()
}

pub fn save_positions(app: &AppHandle, positions: &HashMap<String, (i32, i32)>) {
    if let Ok(store) = app.store(FILE) {
        store.set(POSITIONS, json!(positions));
        let _ = store.save();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_are_sensible() {
        let settings = DesktopSettings::default();
        assert_eq!(settings.hotkey, "Ctrl+Alt+Space");
        assert!(settings.overlay_blur_hide);
        assert!(!settings.close_to_tray);
        assert!(!settings.start_minimized);
        assert!(!settings.notifications_paused);
    }

    #[test]
    fn the_kill_shortcut_defaults_and_is_sanitised() {
        assert_eq!(
            DesktopSettings::default().kill_hotkey,
            "Ctrl+Alt+Shift+Escape"
        );
        assert_eq!(
            parse(Some(json!({ "killHotkey": "Alt+Tab" }))).kill_hotkey,
            "Ctrl+Alt+Shift+Escape"
        );
        assert_eq!(
            parse(Some(json!({ "killHotkey": "control+alt+k" }))).kill_hotkey,
            "Ctrl+Alt+K"
        );
    }

    #[test]
    fn missing_fields_fall_back_to_defaults() {
        let parsed = parse(Some(json!({ "closeToTray": true })));
        assert!(parsed.close_to_tray);
        assert_eq!(parsed.hotkey, "Ctrl+Alt+Space");
        assert!(parsed.overlay_blur_hide);
    }

    #[test]
    fn broken_values_fall_back_to_defaults() {
        assert_eq!(parse(None), DesktopSettings::default());
        assert_eq!(parse(Some(json!("nope"))), DesktopSettings::default());
        assert_eq!(
            parse(Some(json!({ "closeToTray": "yes" }))),
            DesktopSettings::default()
        );
    }

    #[test]
    fn an_unusable_saved_hotkey_is_replaced() {
        assert_eq!(
            parse(Some(json!({ "hotkey": "Alt+Tab" }))).hotkey,
            "Ctrl+Alt+Space"
        );
        assert_eq!(
            parse(Some(json!({ "hotkey": "banana" }))).hotkey,
            "Ctrl+Alt+Space"
        );
        assert_eq!(
            parse(Some(json!({ "hotkey": "alt+control+j" }))).hotkey,
            "Ctrl+Alt+J"
        );
    }

    #[test]
    fn patches_change_only_what_they_name() {
        let mut settings = DesktopSettings::default();
        settings.apply(&SettingsPatch {
            close_to_tray: Some(true),
            notifications_paused: Some(true),
            ..SettingsPatch::default()
        });
        assert!(settings.close_to_tray);
        assert!(settings.notifications_paused);
        assert!(settings.overlay_blur_hide);
        assert!(!settings.start_minimized);
    }

    #[test]
    fn closing_hides_only_with_a_working_tray() {
        let mut settings = DesktopSettings::default();
        assert_eq!(close_action(&settings, true, false), CloseAction::Quit);
        settings.close_to_tray = true;
        assert_eq!(
            close_action(&settings, true, false),
            CloseAction::HideToTray
        );
        assert_eq!(close_action(&settings, false, false), CloseAction::Quit);
        assert_eq!(close_action(&settings, true, true), CloseAction::Quit);
    }

    #[test]
    fn starting_minimized_needs_a_tray_to_come_back_from() {
        let mut settings = DesktopSettings::default();
        assert!(!starts_hidden(&settings, true));
        settings.start_minimized = true;
        assert!(starts_hidden(&settings, true));
        assert!(!starts_hidden(&settings, false));
    }
}
