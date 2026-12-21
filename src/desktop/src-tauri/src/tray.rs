use std::sync::Mutex;

use serde::Deserialize;
use tauri::image::Image;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager};

use crate::{overlay, settings, shell};

pub const OPEN: &str = "open";
pub const SUMMON: &str = "summon";
pub const PRESENCE: &str = "presence";
pub const PAUSE: &str = "pause";
pub const SETTINGS: &str = "settings";
pub const QUIT: &str = "quit";

const SIZE: u32 = 32;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrayAction {
    Open,
    Summon,
    Presence,
    TogglePause,
    Settings,
    Quit,
}

impl TrayAction {
    pub fn from_id(id: &str) -> Option<Self> {
        Some(match id {
            OPEN => Self::Open,
            SUMMON => Self::Summon,
            PRESENCE => Self::Presence,
            PAUSE => Self::TogglePause,
            SETTINGS => Self::Settings,
            QUIT => Self::Quit,
            _ => return None,
        })
    }
}

#[cfg(test)]
const MENU_IDS: [&str; 6] = [OPEN, SUMMON, PRESENCE, PAUSE, SETTINGS, QUIT];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TrayState {
    Offline,
    Connecting,
    Idle,
    Busy,
    Approval,
}

impl TrayState {
    pub fn tooltip(self) -> &'static str {
        match self {
            Self::Offline => "Jarvis: offline",
            Self::Connecting => "Jarvis: connecting",
            Self::Idle => "Jarvis: ready",
            Self::Busy => "Jarvis: working",
            Self::Approval => "Jarvis: waiting for your approval",
        }
    }

    fn color(self) -> [u8; 3] {
        match self {
            Self::Offline => [122, 134, 150],
            Self::Connecting => [255, 184, 77],
            Self::Idle => [53, 224, 255],
            Self::Busy => [96, 165, 250],
            Self::Approval => [255, 138, 76],
        }
    }
}

pub fn icon_rgba(state: TrayState) -> Vec<u8> {
    let [r, g, b] = state.color();
    let centre = (SIZE as f32 - 1.0) / 2.0;
    let mut pixels = vec![0u8; (SIZE * SIZE * 4) as usize];
    for y in 0..SIZE {
        for x in 0..SIZE {
            let dx = x as f32 - centre;
            let dy = y as f32 - centre;
            let distance = (dx * dx + dy * dy).sqrt();
            let on = match state {
                TrayState::Approval => distance <= 14.0,
                TrayState::Offline => (11.0..=14.0).contains(&distance),
                TrayState::Busy => (11.0..=14.0).contains(&distance) || distance <= 7.0,
                _ => (11.0..=14.0).contains(&distance) || distance <= 4.5,
            };
            if on {
                let offset = ((y * SIZE + x) * 4) as usize;
                pixels[offset..offset + 4].copy_from_slice(&[r, g, b, 255]);
            }
        }
    }
    pixels
}

fn icon(state: TrayState) -> Image<'static> {
    Image::new_owned(icon_rgba(state), SIZE, SIZE)
}

#[cfg(target_os = "linux")]
pub fn host_available() -> bool {
    const WATCHERS: [&str; 2] = [
        "org.kde.StatusNotifierWatcher",
        "org.ayatana.indicator.application",
    ];
    let Ok(connection) = zbus::blocking::Connection::session() else {
        return false;
    };
    let Ok(bus) = zbus::blocking::fdo::DBusProxy::new(&connection) else {
        return false;
    };
    WATCHERS.iter().any(|name| {
        zbus::names::BusName::try_from(*name)
            .ok()
            .is_some_and(|name| bus.name_has_owner(name).unwrap_or(false))
    })
}

#[cfg(not(target_os = "linux"))]
pub fn host_available() -> bool {
    true
}

pub struct TrayHandles {
    tray: Mutex<Option<TrayIcon>>,
    pause: Mutex<Option<CheckMenuItem<tauri::Wry>>>,
}

impl TrayHandles {
    pub fn new() -> Self {
        Self {
            tray: Mutex::new(None),
            pause: Mutex::new(None),
        }
    }

    pub fn available(&self) -> bool {
        self.tray
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_some()
    }
}

impl Default for TrayHandles {
    fn default() -> Self {
        Self::new()
    }
}

pub fn run_action(app: &AppHandle, action: TrayAction) {
    match action {
        TrayAction::Open => shell::show_main(app, None),
        TrayAction::Summon => overlay::toggle(app),
        TrayAction::Presence => shell::show_main(app, Some("presence")),
        TrayAction::Settings => shell::show_main(app, Some("settings")),
        TrayAction::TogglePause => {
            let mut current = settings::load(app);
            current.notifications_paused = !current.notifications_paused;
            shell::store_settings(app, current);
        }
        TrayAction::Quit => shell::quit(app),
    }
}

pub fn build(app: &AppHandle) -> tauri::Result<()> {
    let paused = settings::load(app).notifications_paused;
    let open = MenuItem::with_id(app, OPEN, "Open Jarvis", true, None::<&str>)?;
    let summon = MenuItem::with_id(app, SUMMON, "Summon overlay", true, None::<&str>)?;
    let presence = MenuItem::with_id(app, PRESENCE, "Presence", true, None::<&str>)?;
    let pause = CheckMenuItem::with_id(
        app,
        PAUSE,
        "Pause notifications",
        true,
        paused,
        None::<&str>,
    )?;
    let preferences = MenuItem::with_id(app, SETTINGS, "Settings", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, QUIT, "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(
        app,
        &[
            &open,
            &summon,
            &presence,
            &PredefinedMenuItem::separator(app)?,
            &pause,
            &preferences,
            &PredefinedMenuItem::separator(app)?,
            &quit,
        ],
    )?;
    let tray = TrayIconBuilder::with_id("jarvis")
        .icon(icon(TrayState::Connecting))
        .tooltip(TrayState::Connecting.tooltip())
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| {
            if let Some(action) = TrayAction::from_id(event.id().as_ref()) {
                run_action(app, action);
            }
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                shell::show_main(tray.app_handle(), None);
            }
        })
        .build(app)?;
    let handles = app.state::<TrayHandles>();
    *handles.tray.lock().unwrap_or_else(|e| e.into_inner()) = Some(tray);
    *handles.pause.lock().unwrap_or_else(|e| e.into_inner()) = Some(pause);
    Ok(())
}

pub fn set_state(app: &AppHandle, state: TrayState) {
    let handles = app.state::<TrayHandles>();
    let guard = handles.tray.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(tray) = guard.as_ref() {
        let _ = tray.set_icon(Some(icon(state)));
        let _ = tray.set_tooltip(Some(state.tooltip()));
    }
}

pub fn sync_pause(app: &AppHandle, paused: bool) {
    let handles = app.state::<TrayHandles>();
    let guard = handles.pause.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(item) = guard.as_ref() {
        let _ = item.set_checked(paused);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_menu_id_maps_to_an_action() {
        let actions: Vec<TrayAction> = MENU_IDS
            .iter()
            .map(|id| TrayAction::from_id(id).expect("known id"))
            .collect();
        assert_eq!(
            actions,
            [
                TrayAction::Open,
                TrayAction::Summon,
                TrayAction::Presence,
                TrayAction::TogglePause,
                TrayAction::Settings,
                TrayAction::Quit,
            ]
        );
        assert_eq!(TrayAction::from_id("nope"), None);
    }

    #[test]
    fn icons_are_the_right_size_and_differ_by_state() {
        let states = [
            TrayState::Offline,
            TrayState::Connecting,
            TrayState::Idle,
            TrayState::Busy,
            TrayState::Approval,
        ];
        let icons: Vec<Vec<u8>> = states.iter().map(|state| icon_rgba(*state)).collect();
        for pixels in &icons {
            assert_eq!(pixels.len(), (SIZE * SIZE * 4) as usize);
            assert!(pixels.chunks(4).any(|pixel| pixel[3] == 255));
        }
        for (index, left) in icons.iter().enumerate() {
            for right in icons.iter().skip(index + 1) {
                assert_ne!(left, right);
            }
        }
    }

    #[test]
    fn tooltips_name_the_state() {
        assert_eq!(TrayState::Offline.tooltip(), "Jarvis: offline");
        assert!(TrayState::Approval.tooltip().contains("approval"));
    }

    #[test]
    fn states_deserialise_from_the_frontend() {
        let state: TrayState = serde_json::from_str("\"approval\"").unwrap();
        assert_eq!(state, TrayState::Approval);
        assert!(serde_json::from_str::<TrayState>("\"loud\"").is_err());
    }
}
