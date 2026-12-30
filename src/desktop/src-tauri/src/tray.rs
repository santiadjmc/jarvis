use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

use serde::Deserialize;
use tauri::image::Image;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager};

use crate::briefing::service::BriefingService;
use crate::widgets::{self, WidgetSettings};
use crate::{overlay, settings, shell};

pub const OPEN: &str = "open";
pub const SUMMON: &str = "summon";
pub const PRESENCE: &str = "presence";
pub const ALERTS: &str = "alerts";
pub const PAUSE: &str = "pause";
pub const LISTEN: &str = "listen";
pub const WIDGETS: &str = "widgets";
pub const GHOST: &str = "ghost";
pub const BRIEF: &str = "brief";
pub const AUTONOMY: &str = "autonomy";
pub const SETTINGS: &str = "settings";
pub const CONTROL: &str = "control";
pub const QUIT: &str = "quit";

const SIZE: u32 = 32;
const LOWER_LABEL: &str = "Autonomy: back to Ask";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrayAction {
    Open,
    Summon,
    Presence,
    Alerts,
    TogglePause,
    ToggleListening,
    ToggleWidgets,
    ToggleClickThrough,
    BriefNow,
    LowerAutonomy,
    ToggleControl,
    Settings,
    Quit,
}

impl TrayAction {
    pub fn from_id(id: &str) -> Option<Self> {
        Some(match id {
            OPEN => Self::Open,
            SUMMON => Self::Summon,
            PRESENCE => Self::Presence,
            ALERTS => Self::Alerts,
            PAUSE => Self::TogglePause,
            LISTEN => Self::ToggleListening,
            WIDGETS => Self::ToggleWidgets,
            GHOST => Self::ToggleClickThrough,
            BRIEF => Self::BriefNow,
            AUTONOMY => Self::LowerAutonomy,
            CONTROL => Self::ToggleControl,
            SETTINGS => Self::Settings,
            QUIT => Self::Quit,
            _ => return None,
        })
    }
}

#[cfg(test)]
const MENU_IDS: [&str; 13] = [
    OPEN, SUMMON, PRESENCE, ALERTS, BRIEF, AUTONOMY, CONTROL, PAUSE, LISTEN, WIDGETS, GHOST,
    SETTINGS, QUIT,
];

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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Autonomy {
    Ask,
    On,
    Full,
}

impl Autonomy {
    pub fn label(self) -> &'static str {
        match self {
            Self::Ask => "asks first",
            Self::On => "auto-approve",
            Self::Full => "full autonomy",
        }
    }

    fn badge(self) -> Option<([u8; 3], f32)> {
        match self {
            Self::Ask => None,
            Self::On => Some(([255, 184, 77], 4.0)),
            Self::Full => Some(([255, 45, 85], 6.0)),
        }
    }
}

const MIC_DOT: [u8; 3] = [255, 70, 70];
const ALERT_DOT: [u8; 3] = [255, 98, 64];
const BADGE_RING: [u8; 3] = [5, 11, 20];

#[cfg(test)]
pub fn icon_rgba(state: TrayState) -> Vec<u8> {
    icon_rgba_full(state, false, None)
}

#[cfg(test)]
pub fn icon_rgba_full(state: TrayState, mic: bool, autonomy: Option<Autonomy>) -> Vec<u8> {
    icon_rgba_alerts(state, mic, autonomy, 0)
}

pub fn icon_rgba_alerts(
    state: TrayState,
    mic: bool,
    autonomy: Option<Autonomy>,
    alerts: u32,
) -> Vec<u8> {
    let mut pixels = base_pixels(state);
    if alerts > 0 {
        let radius = 7.0f32;
        let (cx, cy) = (radius + 1.0, radius + 1.0);
        for y in 0..SIZE {
            for x in 0..SIZE {
                let dx = x as f32 - cx;
                let dy = y as f32 - cy;
                let distance = (dx * dx + dy * dy).sqrt();
                if distance <= radius + 1.5 {
                    let paint = if distance <= radius {
                        ALERT_DOT
                    } else {
                        BADGE_RING
                    };
                    let offset = ((y * SIZE + x) * 4) as usize;
                    pixels[offset..offset + 4]
                        .copy_from_slice(&[paint[0], paint[1], paint[2], 255]);
                }
            }
        }
    }
    if let Some((colour, radius)) = autonomy.and_then(Autonomy::badge) {
        let (cx, cy) = (SIZE as f32 - radius - 1.0, radius + 1.0);
        for y in 0..SIZE {
            for x in 0..SIZE {
                let dx = x as f32 - cx;
                let dy = y as f32 - cy;
                let distance = (dx * dx + dy * dy).sqrt();
                if distance <= radius + 1.5 {
                    let paint = if distance <= radius {
                        colour
                    } else {
                        BADGE_RING
                    };
                    let offset = ((y * SIZE + x) * 4) as usize;
                    pixels[offset..offset + 4]
                        .copy_from_slice(&[paint[0], paint[1], paint[2], 255]);
                }
            }
        }
    }
    if mic {
        let size = SIZE as f32;
        let (cx, cy) = (size - 8.0, size - 8.0);
        for y in 0..SIZE {
            for x in 0..SIZE {
                let dx = x as f32 - cx;
                let dy = y as f32 - cy;
                let distance = (dx * dx + dy * dy).sqrt();
                if distance <= 7.5 {
                    let offset = ((y * SIZE + x) * 4) as usize;
                    let colour = if distance <= 5.5 {
                        MIC_DOT
                    } else {
                        [5, 11, 20]
                    };
                    pixels[offset..offset + 4]
                        .copy_from_slice(&[colour[0], colour[1], colour[2], 255]);
                }
            }
        }
    }
    pixels
}

fn base_pixels(state: TrayState) -> Vec<u8> {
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

fn icon(state: TrayState, mic: bool, autonomy: Option<Autonomy>, alerts: u32) -> Image<'static> {
    Image::new_owned(icon_rgba_alerts(state, mic, autonomy, alerts), SIZE, SIZE)
}

pub fn alerts_label(alerts: u32) -> String {
    match alerts {
        0 => "Alerts".to_string(),
        n => format!("Alerts ({n})"),
    }
}

#[cfg(test)]
pub fn tooltip_for(state: TrayState, mic: bool, autonomy: Option<Autonomy>) -> String {
    tooltip_with_alerts(state, mic, autonomy, 0)
}

pub fn tooltip_with_alerts(
    state: TrayState,
    mic: bool,
    autonomy: Option<Autonomy>,
    alerts: u32,
) -> String {
    let mut text = state.tooltip().to_string();
    if mic {
        text.push_str(" (microphone on)");
    }
    if let Some(level) = autonomy.filter(|level| *level != Autonomy::Ask) {
        text.push_str(" - ");
        text.push_str(level.label());
    }
    if alerts > 0 {
        text.push_str(&format!(
            " - {alerts} alert{} pending",
            if alerts == 1 { "" } else { "s" }
        ));
    }
    text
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
    listen: Mutex<Option<CheckMenuItem<tauri::Wry>>>,
    widgets: Mutex<Option<CheckMenuItem<tauri::Wry>>>,
    ghost: Mutex<Option<CheckMenuItem<tauri::Wry>>>,
    lower: Mutex<Option<MenuItem<tauri::Wry>>>,
    control: Mutex<Option<MenuItem<tauri::Wry>>>,
    alerts_item: Mutex<Option<MenuItem<tauri::Wry>>>,
    alerts: AtomicU32,
    autonomy: Mutex<Option<Autonomy>>,
    state: Mutex<TrayState>,
    mic: AtomicBool,
}

impl TrayHandles {
    pub fn new() -> Self {
        Self {
            tray: Mutex::new(None),
            pause: Mutex::new(None),
            listen: Mutex::new(None),
            widgets: Mutex::new(None),
            ghost: Mutex::new(None),
            lower: Mutex::new(None),
            control: Mutex::new(None),
            alerts_item: Mutex::new(None),
            alerts: AtomicU32::new(0),
            autonomy: Mutex::new(None),
            state: Mutex::new(TrayState::Connecting),
            mic: AtomicBool::new(false),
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
        TrayAction::Presence | TrayAction::Alerts => shell::show_main(app, Some("presence")),
        TrayAction::Settings => shell::show_main(app, Some("settings")),
        TrayAction::TogglePause => {
            let mut current = settings::load(app);
            current.notifications_paused = !current.notifications_paused;
            shell::store_settings(app, current);
        }
        TrayAction::ToggleListening => {
            if let Some(voice) = app.try_state::<Arc<crate::voice::runtime::VoiceService>>() {
                let paused = voice.state().is_some_and(|state| state.paused);
                voice.send(crate::voice::controller::Msg::Paused(!paused));
            }
        }
        TrayAction::ToggleWidgets => widgets::toggle(app),
        TrayAction::ToggleClickThrough => widgets::toggle_click_through(app),
        TrayAction::BriefNow => {
            if let Some(service) = app.try_state::<BriefingService>() {
                service.brief_now();
            }
        }
        TrayAction::LowerAutonomy => shell::lower_autonomy(app),
        TrayAction::ToggleControl => {
            if crate::control::kill::global().is_killed() {
                crate::control::resume(app);
            } else {
                crate::control::pull(app, "tray");
            }
        }
        TrayAction::Quit => shell::quit(app),
    }
}

pub fn build(app: &AppHandle) -> tauri::Result<()> {
    let paused = settings::load(app).notifications_paused;
    let open = MenuItem::with_id(app, OPEN, "Open Jarvis", true, None::<&str>)?;
    let summon = MenuItem::with_id(app, SUMMON, "Summon overlay", true, None::<&str>)?;
    let presence = MenuItem::with_id(app, PRESENCE, "Presence", true, None::<&str>)?;
    let alerts_item = MenuItem::with_id(app, ALERTS, alerts_label(0), true, None::<&str>)?;
    let pause = CheckMenuItem::with_id(
        app,
        PAUSE,
        "Pause notifications",
        true,
        paused,
        None::<&str>,
    )?;
    let listen = CheckMenuItem::with_id(app, LISTEN, "Pause listening", true, false, None::<&str>)?;
    let wanted = widgets::load(app);
    let brief = MenuItem::with_id(app, BRIEF, "Brief me now", true, None::<&str>)?;
    let widget_item = CheckMenuItem::with_id(
        app,
        WIDGETS,
        "Show widgets",
        true,
        wanted.enabled,
        None::<&str>,
    )?;
    let ghost = CheckMenuItem::with_id(
        app,
        GHOST,
        "Widgets click-through",
        true,
        wanted.click_through,
        None::<&str>,
    )?;
    let lower = MenuItem::with_id(app, AUTONOMY, LOWER_LABEL, false, None::<&str>)?;
    let control = MenuItem::with_id(
        app,
        CONTROL,
        control_label(crate::control::kill::global().is_killed()),
        true,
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
            &alerts_item,
            &brief,
            &lower,
            &control,
            &PredefinedMenuItem::separator(app)?,
            &pause,
            &listen,
            &widget_item,
            &ghost,
            &preferences,
            &PredefinedMenuItem::separator(app)?,
            &quit,
        ],
    )?;
    let tray = TrayIconBuilder::with_id("jarvis")
        .icon(icon(TrayState::Connecting, false, None, 0))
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
    *handles.listen.lock().unwrap_or_else(|e| e.into_inner()) = Some(listen);
    *handles.widgets.lock().unwrap_or_else(|e| e.into_inner()) = Some(widget_item);
    *handles.ghost.lock().unwrap_or_else(|e| e.into_inner()) = Some(ghost);
    *handles.lower.lock().unwrap_or_else(|e| e.into_inner()) = Some(lower);
    *handles.control.lock().unwrap_or_else(|e| e.into_inner()) = Some(control);
    *handles
        .alerts_item
        .lock()
        .unwrap_or_else(|e| e.into_inner()) = Some(alerts_item);
    Ok(())
}

pub fn control_label(killed: bool) -> &'static str {
    if killed {
        "Resume device control"
    } else {
        "Stop device control"
    }
}

pub fn sync_control(app: &AppHandle, killed: bool) {
    let Some(handles) = app.try_state::<TrayHandles>() else {
        return;
    };
    let item = handles
        .control
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    if let Some(item) = item {
        let _ = item.set_text(control_label(killed));
    }
}

fn refresh(app: &AppHandle) {
    let Some(handles) = app.try_state::<TrayHandles>() else {
        return;
    };
    let state = *handles.state.lock().unwrap_or_else(|e| e.into_inner());
    let mic = handles.mic.load(Ordering::Relaxed);
    let autonomy = *handles.autonomy.lock().unwrap_or_else(|e| e.into_inner());
    let alerts = handles.alerts.load(Ordering::Relaxed);
    let guard = handles.tray.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(tray) = guard.as_ref() {
        let _ = tray.set_icon(Some(icon(state, mic, autonomy, alerts)));
        let _ = tray.set_tooltip(Some(tooltip_with_alerts(state, mic, autonomy, alerts)));
    }
    drop(guard);
    let lower = handles.lower.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(item) = lower.as_ref() {
        let raised = matches!(autonomy, Some(Autonomy::On | Autonomy::Full));
        let _ = item.set_enabled(raised);
    }
}

pub fn set_autonomy(app: &AppHandle, level: Option<Autonomy>) {
    if let Some(handles) = app.try_state::<TrayHandles>() {
        let mut current = handles.autonomy.lock().unwrap_or_else(|e| e.into_inner());
        if *current == level {
            return;
        }
        *current = level;
    }
    refresh(app);
}

pub fn set_alerts(app: &AppHandle, count: u32) {
    if let Some(handles) = app.try_state::<TrayHandles>() {
        if handles.alerts.swap(count, Ordering::Relaxed) == count {
            return;
        }
        let item = handles
            .alerts_item
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(item) = item.as_ref() {
            let _ = item.set_text(alerts_label(count));
        }
    }
    refresh(app);
}

pub fn set_state(app: &AppHandle, state: TrayState) {
    if let Some(handles) = app.try_state::<TrayHandles>() {
        *handles.state.lock().unwrap_or_else(|e| e.into_inner()) = state;
    }
    refresh(app);
}

pub fn set_mic_live(app: &AppHandle, live: bool) {
    if let Some(handles) = app.try_state::<TrayHandles>() {
        if handles.mic.swap(live, Ordering::Relaxed) == live {
            return;
        }
    }
    refresh(app);
}

pub fn sync_listen_pause(app: &AppHandle, paused: bool) {
    let Some(handles) = app.try_state::<TrayHandles>() else {
        return;
    };
    let guard = handles.listen.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(item) = guard.as_ref() {
        let _ = item.set_checked(paused);
    }
}

pub fn sync_widgets(app: &AppHandle, settings: &WidgetSettings) {
    let Some(handles) = app.try_state::<TrayHandles>() else {
        return;
    };
    let widgets = handles.widgets.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(item) = widgets.as_ref() {
        let _ = item.set_checked(settings.enabled);
    }
    drop(widgets);
    let ghost = handles.ghost.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(item) = ghost.as_ref() {
        let _ = item.set_checked(settings.click_through);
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
                TrayAction::Alerts,
                TrayAction::BriefNow,
                TrayAction::LowerAutonomy,
                TrayAction::ToggleControl,
                TrayAction::TogglePause,
                TrayAction::ToggleListening,
                TrayAction::ToggleWidgets,
                TrayAction::ToggleClickThrough,
                TrayAction::Settings,
                TrayAction::Quit,
            ]
        );
        assert_eq!(TrayAction::from_id("nope"), None);
    }

    #[test]
    fn the_control_item_names_the_next_step() {
        assert_eq!(control_label(false), "Stop device control");
        assert_eq!(control_label(true), "Resume device control");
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
    fn the_mic_dot_changes_the_icon_without_changing_its_size() {
        for state in [TrayState::Idle, TrayState::Busy, TrayState::Offline] {
            let plain = icon_rgba_full(state, false, None);
            let live = icon_rgba_full(state, true, None);
            assert_eq!(plain, icon_rgba(state));
            assert_eq!(plain.len(), live.len());
            assert_ne!(plain, live);
            let red = live
                .chunks(4)
                .filter(|p| p[0] == 255 && p[1] == 70 && p[2] == 70)
                .count();
            assert!(red > 40);
        }
    }

    #[test]
    fn the_tooltip_mentions_a_live_microphone() {
        assert_eq!(tooltip_for(TrayState::Idle, false, None), "Jarvis: ready");
        assert!(tooltip_for(TrayState::Idle, true, None).contains("microphone on"));
    }

    #[test]
    fn the_tooltip_names_a_raised_autonomy_level() {
        let ask = tooltip_for(TrayState::Idle, false, Some(Autonomy::Ask));
        assert_eq!(ask, "Jarvis: ready");
        let on = tooltip_for(TrayState::Idle, false, Some(Autonomy::On));
        assert_eq!(on, "Jarvis: ready - auto-approve");
        let full = tooltip_for(TrayState::Busy, true, Some(Autonomy::Full));
        assert!(full.ends_with("full autonomy") && full.contains("microphone on"));
    }

    #[test]
    fn each_autonomy_level_has_its_own_icon() {
        let ask = icon_rgba_full(TrayState::Idle, false, Some(Autonomy::Ask));
        assert_eq!(ask, icon_rgba(TrayState::Idle));
        assert_eq!(ask, icon_rgba_full(TrayState::Idle, false, None));
        let on = icon_rgba_full(TrayState::Idle, false, Some(Autonomy::On));
        let full = icon_rgba_full(TrayState::Idle, false, Some(Autonomy::Full));
        assert_ne!(ask, on);
        assert_ne!(on, full);
        assert_ne!(ask, full);
        let red = full
            .chunks(4)
            .filter(|p| p[0] == 255 && p[1] == 45 && p[2] == 85)
            .count();
        assert!(red > 80);
        assert_eq!(full.len(), (SIZE * SIZE * 4) as usize);
    }

    #[test]
    fn pending_alerts_put_a_badge_on_the_icon_and_a_count_in_the_tooltip() {
        for state in [TrayState::Idle, TrayState::Offline] {
            let none = icon_rgba_alerts(state, false, None, 0);
            let some = icon_rgba_alerts(state, false, None, 3);
            assert_eq!(none, icon_rgba(state));
            assert_eq!(none.len(), some.len());
            assert_ne!(none, some);
            let badge = some
                .chunks(4)
                .filter(|p| p[0] == 255 && p[1] == 98 && p[2] == 64)
                .count();
            assert!(badge > 80);
        }
        assert_eq!(
            tooltip_with_alerts(TrayState::Idle, false, None, 0),
            "Jarvis: ready"
        );
        assert_eq!(
            tooltip_with_alerts(TrayState::Idle, false, None, 1),
            "Jarvis: ready - 1 alert pending"
        );
        assert!(
            tooltip_with_alerts(TrayState::Busy, true, Some(Autonomy::On), 2)
                .ends_with("2 alerts pending")
        );
        assert_eq!(alerts_label(0), "Alerts");
        assert_eq!(alerts_label(4), "Alerts (4)");
    }

    #[test]
    fn autonomy_deserialises_from_the_frontend() {
        let level: Autonomy = serde_json::from_str("\"full\"").unwrap();
        assert_eq!(level, Autonomy::Full);
        assert!(serde_json::from_str::<Autonomy>("\"reckless\"").is_err());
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
