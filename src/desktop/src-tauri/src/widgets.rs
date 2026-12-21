use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{
    AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};
use tauri_plugin_store::StoreExt;

use crate::overlay::{self, MonitorBox};
use crate::shell::ShellState;
use crate::tray;

pub const LABEL: &str = "widgets";
pub const CHANGED: &str = "jarvis://widgets-changed";
pub const FEED: &str = "jarvis://widget-feed";
pub const KINDS: [&str; 5] = ["next", "weather", "status", "voice", "proactive"];
pub const WIDTH: f64 = 320.0;
pub const MIN_HEIGHT: f64 = 72.0;
pub const MAX_HEIGHT: f64 = 720.0;
pub const MARGIN: f64 = 16.0;
pub const SNAP: f64 = 56.0;
const DEFAULT_HEIGHT: f64 = 240.0;
const SETTLE: Duration = Duration::from_millis(450);
const MOVE_TOLERANCE: i32 = 3;
const FILE: &str = "desktop.json";
const SETTINGS: &str = "widgets";
const POSITIONS: &str = "widgetPositions";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Anchor {
    TopLeft,
    Top,
    TopRight,
    Left,
    Right,
    BottomLeft,
    Bottom,
    BottomRight,
    Free,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct WidgetSettings {
    pub enabled: bool,
    pub start_with_app: bool,
    pub strip: bool,
    pub items: Vec<String>,
    pub anchor: Anchor,
    pub monitor: Option<String>,
    pub opacity: f64,
    pub click_through: bool,
    pub always_on_top: bool,
    pub weather_location: String,
}

impl Default for WidgetSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            start_with_app: false,
            strip: true,
            items: ["next", "status", "voice", "proactive"]
                .iter()
                .map(|item| item.to_string())
                .collect(),
            anchor: Anchor::TopRight,
            monitor: None,
            opacity: 0.92,
            click_through: false,
            always_on_top: true,
            weather_location: String::new(),
        }
    }
}

impl WidgetSettings {
    pub fn sanitised(mut self) -> Self {
        let mut seen = Vec::new();
        for item in self.items.drain(..) {
            if KINDS.contains(&item.as_str()) && !seen.contains(&item) {
                seen.push(item);
            }
        }
        self.items = seen;
        self.opacity = if self.opacity.is_finite() {
            self.opacity.clamp(0.3, 1.0)
        } else {
            WidgetSettings::default().opacity
        };
        self.monitor = self.monitor.filter(|key| !key.is_empty());
        self.weather_location = self
            .weather_location
            .trim()
            .chars()
            .take(100)
            .collect::<String>();
        self
    }

    pub fn visible(&self) -> bool {
        self.enabled && !self.items.is_empty()
    }
}

pub fn parse(value: Option<Value>) -> WidgetSettings {
    value
        .and_then(|raw| serde_json::from_value::<WidgetSettings>(raw).ok())
        .unwrap_or_default()
        .sanitised()
}

pub fn launch_settings(mut settings: WidgetSettings) -> WidgetSettings {
    if !settings.start_with_app {
        settings.enabled = false;
    }
    settings
}

pub fn load(app: &AppHandle) -> WidgetSettings {
    parse(app.store(FILE).ok().and_then(|store| store.get(SETTINGS)))
}

pub fn save(app: &AppHandle, settings: &WidgetSettings) {
    if let Ok(store) = app.store(FILE) {
        store.set(SETTINGS, json!(settings));
        let _ = store.save();
    }
}

pub fn load_positions(app: &AppHandle) -> HashMap<String, (i32, i32)> {
    app.store(FILE)
        .ok()
        .and_then(|store| store.get(POSITIONS))
        .and_then(|raw| serde_json::from_value(raw).ok())
        .unwrap_or_default()
}

fn save_positions(app: &AppHandle, positions: &HashMap<String, (i32, i32)>) {
    if let Ok(store) = app.store(FILE) {
        store.set(POSITIONS, json!(positions));
        let _ = store.save();
    }
}

pub fn pick_monitor_index(
    monitors: &[MonitorBox],
    wanted: Option<&str>,
    primary: usize,
) -> Option<usize> {
    if monitors.is_empty() {
        return None;
    }
    wanted
        .and_then(|key| monitors.iter().position(|monitor| monitor.key() == key))
        .or(Some(primary.min(monitors.len() - 1)))
}

fn clamp_into(monitor: &MonitorBox, position: (i32, i32), size: (i32, i32)) -> (i32, i32) {
    let max_x = (monitor.x + monitor.width - size.0).max(monitor.x);
    let max_y = (monitor.y + monitor.height - size.1).max(monitor.y);
    (
        position.0.clamp(monitor.x, max_x),
        position.1.clamp(monitor.y, max_y),
    )
}

pub fn place(
    monitor: &MonitorBox,
    anchor: Anchor,
    size: (i32, i32),
    margin: i32,
    saved: Option<(i32, i32)>,
) -> (i32, i32) {
    let (width, height) = size;
    let left = monitor.x + margin;
    let right = monitor.x + monitor.width - width - margin;
    let centre_x = monitor.x + (monitor.width - width) / 2;
    let top = monitor.y + margin;
    let bottom = monitor.y + monitor.height - height - margin;
    let centre_y = monitor.y + (monitor.height - height) / 2;
    let spot = match anchor {
        Anchor::TopLeft => (left, top),
        Anchor::Top => (centre_x, top),
        Anchor::TopRight => (right, top),
        Anchor::Left => (left, centre_y),
        Anchor::Right => (right, centre_y),
        Anchor::BottomLeft => (left, bottom),
        Anchor::Bottom => (centre_x, bottom),
        Anchor::BottomRight => (right, bottom),
        Anchor::Free => {
            return saved
                .map(|position| clamp_into(monitor, position, size))
                .unwrap_or((right, top))
        }
    };
    clamp_into(monitor, spot, size)
}

pub fn snap_anchor(
    monitor: &MonitorBox,
    position: (i32, i32),
    size: (i32, i32),
    threshold: i32,
) -> Anchor {
    let near_left = position.0 - monitor.x <= threshold;
    let near_right = monitor.x + monitor.width - (position.0 + size.0) <= threshold;
    let near_top = position.1 - monitor.y <= threshold;
    let near_bottom = monitor.y + monitor.height - (position.1 + size.1) <= threshold;
    match (near_left, near_right, near_top, near_bottom) {
        (true, _, true, _) => Anchor::TopLeft,
        (_, true, true, _) => Anchor::TopRight,
        (true, _, _, true) => Anchor::BottomLeft,
        (_, true, _, true) => Anchor::BottomRight,
        _ => Anchor::Free,
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Plan {
    pub visible: bool,
    pub monitor_key: Option<String>,
    pub position: (i32, i32),
    pub size: (f64, f64),
    pub ignore_cursor: bool,
    pub always_on_top: bool,
}

pub fn plan(
    settings: &WidgetSettings,
    monitors: &[MonitorBox],
    primary: usize,
    scale: f64,
    height: f64,
    positions: &HashMap<String, (i32, i32)>,
) -> Plan {
    let index = pick_monitor_index(monitors, settings.monitor.as_deref(), primary);
    let fits = index.map_or(MAX_HEIGHT, |index| {
        (f64::from(monitors[index].height) / scale - 2.0 * MARGIN).max(MIN_HEIGHT)
    });
    let height = height.clamp(MIN_HEIGHT, MAX_HEIGHT).min(fits);
    let size = (WIDTH, height);
    let (monitor_key, position) = match index {
        Some(index) => {
            let monitor = &monitors[index];
            let physical = (
                (WIDTH * scale).round() as i32,
                (height * scale).round() as i32,
            );
            let saved = positions.get(&monitor.key()).copied();
            let margin = (MARGIN * scale).round() as i32;
            (
                Some(monitor.key()),
                place(monitor, settings.anchor, physical, margin, saved),
            )
        }
        None => (None, (0, 0)),
    };
    Plan {
        visible: settings.visible() && index.is_some(),
        monitor_key,
        position,
        size,
        ignore_cursor: settings.click_through,
        always_on_top: settings.always_on_top,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Lifecycle {
    Create,
    Update,
    Close,
    Wait,
    Idle,
}

pub fn lifecycle(wanted: bool, exists: bool, closing: bool) -> Lifecycle {
    match (wanted, exists, closing) {
        (true, _, true) | (false, true, true) => Lifecycle::Wait,
        (true, false, false) => Lifecycle::Create,
        (true, true, false) => Lifecycle::Update,
        (false, true, false) => Lifecycle::Close,
        (false, false, _) => Lifecycle::Idle,
    }
}

pub fn moved_by_user(planned: (i32, i32), actual: (i32, i32)) -> bool {
    (planned.0 - actual.0).abs() > MOVE_TOLERANCE || (planned.1 - actual.1).abs() > MOVE_TOLERANCE
}

pub fn clamp_height(height: f64) -> f64 {
    if height.is_finite() {
        height.clamp(MIN_HEIGHT, MAX_HEIGHT).round()
    } else {
        DEFAULT_HEIGHT
    }
}

pub struct WidgetState {
    positions: Mutex<HashMap<String, (i32, i32)>>,
    height: Mutex<f64>,
    planned: Mutex<Option<(i32, i32)>>,
    generation: AtomicU64,
    closing: AtomicBool,
    feed: Mutex<Option<Value>>,
}

impl WidgetState {
    pub fn new(positions: HashMap<String, (i32, i32)>) -> Self {
        Self {
            positions: Mutex::new(positions),
            height: Mutex::new(DEFAULT_HEIGHT),
            planned: Mutex::new(None),
            generation: AtomicU64::new(0),
            closing: AtomicBool::new(false),
            feed: Mutex::new(None),
        }
    }

    pub fn feed(&self) -> Option<Value> {
        self.feed.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    pub fn set_feed(&self, feed: Value) {
        *self.feed.lock().unwrap_or_else(|e| e.into_inner()) = Some(feed);
    }

    fn positions(&self) -> std::sync::MutexGuard<'_, HashMap<String, (i32, i32)>> {
        self.positions.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn height(&self) -> std::sync::MutexGuard<'_, f64> {
        self.height.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn planned(&self) -> std::sync::MutexGuard<'_, Option<(i32, i32)>> {
        self.planned.lock().unwrap_or_else(|e| e.into_inner())
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MonitorInfo {
    pub key: String,
    pub name: String,
    pub primary: bool,
    pub width: i32,
    pub height: i32,
}

struct Screen {
    boxed: MonitorBox,
    scale: f64,
}

fn screens(app: &AppHandle) -> Vec<Screen> {
    app.available_monitors()
        .unwrap_or_default()
        .iter()
        .map(|monitor| Screen {
            boxed: MonitorBox {
                name: monitor.name().cloned().unwrap_or_default(),
                x: monitor.position().x,
                y: monitor.position().y,
                width: monitor.size().width as i32,
                height: monitor.size().height as i32,
            },
            scale: monitor.scale_factor(),
        })
        .collect()
}

fn primary_index(app: &AppHandle, screens: &[Screen]) -> usize {
    app.primary_monitor()
        .ok()
        .flatten()
        .and_then(|primary| {
            screens.iter().position(|screen| {
                screen.boxed.x == primary.position().x && screen.boxed.y == primary.position().y
            })
        })
        .unwrap_or(0)
}

pub fn monitor_infos(app: &AppHandle) -> Vec<MonitorInfo> {
    let screens = screens(app);
    let primary = primary_index(app, &screens);
    screens
        .iter()
        .enumerate()
        .map(|(index, screen)| MonitorInfo {
            key: screen.boxed.key(),
            name: if screen.boxed.name.is_empty() {
                format!("Display {}", index + 1)
            } else {
                screen.boxed.name.clone()
            },
            primary: index == primary,
            width: screen.boxed.width,
            height: screen.boxed.height,
        })
        .collect()
}

fn create(app: &AppHandle, plan: &Plan) -> tauri::Result<WebviewWindow> {
    WebviewWindowBuilder::new(
        app,
        LABEL,
        WebviewUrl::App("index.html?view=widgets".into()),
    )
    .title("Jarvis widgets")
    .inner_size(plan.size.0, plan.size.1)
    .decorations(false)
    .transparent(true)
    .always_on_top(plan.always_on_top)
    .skip_taskbar(true)
    .resizable(false)
    .shadow(false)
    .visible(false)
    .focused(false)
    .build()
}

pub fn apply(app: &AppHandle) {
    let settings = load(app);
    let state = app.state::<WidgetState>();
    let screens = screens(app);
    let boxes: Vec<MonitorBox> = screens.iter().map(|screen| screen.boxed.clone()).collect();
    let primary = primary_index(app, &screens);
    let index = pick_monitor_index(&boxes, settings.monitor.as_deref(), primary);
    let scale = index.map_or(1.0, |index| screens[index].scale);
    let height = *state.height();
    let plan = plan(
        &settings,
        &boxes,
        primary,
        scale,
        height,
        &state.positions(),
    );
    let existing = app.get_webview_window(LABEL);
    let action = lifecycle(
        plan.visible,
        existing.is_some(),
        state.closing.load(Ordering::SeqCst),
    );
    let window = match (action, existing) {
        (Lifecycle::Wait | Lifecycle::Idle, _) => {
            let _ = app.emit(CHANGED, &settings);
            return;
        }
        (Lifecycle::Close, Some(window)) => {
            *state.planned() = None;
            state.closing.store(true, Ordering::SeqCst);
            if window.close().is_err() {
                state.closing.store(false, Ordering::SeqCst);
            }
            let _ = app.emit(CHANGED, &settings);
            return;
        }
        (Lifecycle::Update, Some(window)) => window,
        _ => match create(app, &plan) {
            Ok(window) => window,
            Err(error) => {
                log::warn!("could not create the widget window: {error}");
                return;
            }
        },
    };
    *state.planned() = Some(plan.position);
    let _ = window.set_always_on_top(plan.always_on_top);
    let _ = window.set_size(LogicalSize::new(plan.size.0, plan.size.1));
    let _ = window.set_position(PhysicalPosition::new(plan.position.0, plan.position.1));
    let _ = window.set_ignore_cursor_events(plan.ignore_cursor);
    if !window.is_visible().unwrap_or(false) {
        let _ = window.show();
    }
    let _ = app.emit(CHANGED, &settings);
}

pub fn commit(app: &AppHandle, settings: WidgetSettings) -> WidgetSettings {
    let settings = settings.sanitised();
    save(app, &settings);
    tray::sync_widgets(app, &settings);
    apply(app);
    settings
}

pub fn set_height(app: &AppHandle, height: f64) {
    let state = app.state::<WidgetState>();
    let next = clamp_height(height);
    {
        let mut current = state.height();
        if (*current - next).abs() < 0.5 {
            return;
        }
        *current = next;
    }
    if app.get_webview_window(LABEL).is_some() {
        apply(app);
    }
}

pub fn toggle(app: &AppHandle) {
    let mut settings = load(app);
    settings.enabled = !settings.enabled;
    commit(app, settings);
}

pub fn toggle_click_through(app: &AppHandle) {
    let mut settings = load(app);
    settings.click_through = !settings.click_through;
    commit(app, settings);
}

pub fn on_destroyed(app: &AppHandle) {
    app.state::<WidgetState>()
        .closing
        .store(false, Ordering::SeqCst);
    if !app.state::<ShellState>().is_quitting() {
        apply(app);
    }
}

pub fn on_moved(app: &AppHandle) {
    let state = app.state::<WidgetState>();
    let generation = state.generation.fetch_add(1, Ordering::SeqCst) + 1;
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(SETTLE).await;
        let state = handle.state::<WidgetState>();
        if state.generation.load(Ordering::SeqCst) == generation {
            settle(&handle);
        }
    });
}

fn settle(app: &AppHandle) {
    let Some(window) = app.get_webview_window(LABEL) else {
        return;
    };
    let Ok(position) = window.outer_position() else {
        return;
    };
    let state = app.state::<WidgetState>();
    let planned = *state.planned();
    let actual = (position.x, position.y);
    if planned.is_some_and(|planned| !moved_by_user(planned, actual)) {
        return;
    }
    let screens = screens(app);
    let boxes: Vec<MonitorBox> = screens.iter().map(|screen| screen.boxed.clone()).collect();
    let size = window
        .outer_size()
        .map(|size| (size.width as i32, size.height as i32))
        .unwrap_or((WIDTH as i32, DEFAULT_HEIGHT as i32));
    let centre = (actual.0 + size.0 / 2, actual.1 + size.1 / 2);
    let Some(index) = overlay::pick_monitor(&boxes, Some(centre)) else {
        return;
    };
    let monitor = &boxes[index];
    let threshold = (SNAP * screens[index].scale).round() as i32;
    let anchor = snap_anchor(monitor, actual, size, threshold);
    let mut settings = load(app);
    settings.anchor = anchor;
    settings.monitor = Some(monitor.key());
    if anchor == Anchor::Free {
        let snapshot = {
            let mut positions = state.positions();
            positions.insert(monitor.key(), actual);
            positions.clone()
        };
        save_positions(app, &snapshot);
    }
    commit(app, settings);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn monitor(name: &str, x: i32, y: i32, width: i32, height: i32) -> MonitorBox {
        MonitorBox {
            name: name.into(),
            x,
            y,
            width,
            height,
        }
    }

    fn left() -> MonitorBox {
        monitor("left", 0, 0, 1920, 1080)
    }

    fn right() -> MonitorBox {
        monitor("right", 1920, -200, 2560, 1440)
    }

    #[test]
    fn defaults_show_the_strip_but_not_the_window() {
        let settings = WidgetSettings::default();
        assert!(!settings.enabled);
        assert!(!settings.start_with_app);
        assert!(settings.strip);
        assert_eq!(settings.anchor, Anchor::TopRight);
        assert!(settings.always_on_top);
        assert!(!settings.click_through);
        assert!(!settings.items.contains(&"weather".to_string()));
        assert!(!settings.visible());
    }

    #[test]
    fn missing_and_broken_values_fall_back() {
        assert_eq!(parse(None), WidgetSettings::default());
        assert_eq!(parse(Some(json!("nope"))), WidgetSettings::default());
        assert_eq!(
            parse(Some(json!({ "opacity": "dim" }))),
            WidgetSettings::default()
        );
        let partial = parse(Some(json!({ "enabled": true, "anchor": "bottom-left" })));
        assert!(partial.enabled);
        assert_eq!(partial.anchor, Anchor::BottomLeft);
        assert!(partial.strip);
        assert_eq!(partial.items, WidgetSettings::default().items);
    }

    #[test]
    fn an_unknown_anchor_is_discarded_with_the_rest_of_the_value() {
        assert_eq!(
            parse(Some(json!({ "anchor": "middle-ish", "enabled": true }))),
            WidgetSettings::default()
        );
    }

    #[test]
    fn items_are_filtered_deduplicated_and_kept_in_order() {
        let parsed = parse(Some(
            json!({ "items": ["voice", "bogus", "next", "voice", "weather"] }),
        ));
        assert_eq!(parsed.items, ["voice", "next", "weather"]);
        assert!(!parse(Some(json!({ "items": [] }))).visible());
    }

    #[test]
    fn opacity_is_clamped_and_text_is_trimmed() {
        assert_eq!(parse(Some(json!({ "opacity": 5 }))).opacity, 1.0);
        assert_eq!(parse(Some(json!({ "opacity": 0.01 }))).opacity, 0.3);
        let long = "x".repeat(300);
        let parsed = parse(Some(
            json!({ "weatherLocation": format!("  {long}  "), "monitor": "" }),
        ));
        assert_eq!(parsed.weather_location.len(), 100);
        assert_eq!(parsed.monitor, None);
    }

    #[test]
    fn settings_survive_a_save_and_load_round_trip() {
        let mut settings = WidgetSettings {
            enabled: true,
            start_with_app: true,
            strip: false,
            items: vec!["status".into(), "next".into()],
            anchor: Anchor::Free,
            monitor: Some("DP-1|0,0|1920x1080".into()),
            opacity: 0.55,
            click_through: true,
            always_on_top: false,
            weather_location: "Berlin".into(),
        };
        settings = settings.sanitised();
        let stored = serde_json::to_value(&settings).unwrap();
        assert_eq!(stored["startWithApp"], json!(true));
        assert_eq!(stored["clickThrough"], json!(true));
        assert_eq!(stored["anchor"], json!("free"));
        assert_eq!(parse(Some(stored)), settings);
    }

    #[test]
    fn the_window_only_comes_back_at_launch_when_asked_to() {
        let open = WidgetSettings {
            enabled: true,
            ..WidgetSettings::default()
        };
        assert!(!launch_settings(open.clone()).enabled);
        let remembered = WidgetSettings {
            start_with_app: true,
            ..open
        };
        assert!(launch_settings(remembered).enabled);
    }

    #[test]
    fn corners_sit_inside_the_margin() {
        let monitor = left();
        let size = (320, 240);
        assert_eq!(place(&monitor, Anchor::TopLeft, size, 16, None), (16, 16));
        assert_eq!(
            place(&monitor, Anchor::TopRight, size, 16, None),
            (1920 - 320 - 16, 16)
        );
        assert_eq!(
            place(&monitor, Anchor::BottomLeft, size, 16, None),
            (16, 1080 - 240 - 16)
        );
        assert_eq!(
            place(&monitor, Anchor::BottomRight, size, 16, None),
            (1920 - 320 - 16, 1080 - 240 - 16)
        );
    }

    #[test]
    fn edges_are_centred_along_their_side() {
        let monitor = left();
        let size = (320, 240);
        assert_eq!(
            place(&monitor, Anchor::Top, size, 16, None),
            ((1920 - 320) / 2, 16)
        );
        assert_eq!(
            place(&monitor, Anchor::Bottom, size, 16, None),
            ((1920 - 320) / 2, 1080 - 240 - 16)
        );
        assert_eq!(
            place(&monitor, Anchor::Left, size, 16, None),
            (16, (1080 - 240) / 2)
        );
        assert_eq!(
            place(&monitor, Anchor::Right, size, 16, None),
            (1920 - 320 - 16, (1080 - 240) / 2)
        );
    }

    #[test]
    fn a_second_monitor_with_an_offset_origin_is_respected() {
        let monitor = right();
        assert_eq!(
            place(&monitor, Anchor::BottomLeft, (320, 240), 16, None),
            (1920 + 16, -200 + 1440 - 240 - 16)
        );
        assert_eq!(
            place(&monitor, Anchor::TopRight, (320, 240), 16, None),
            (1920 + 2560 - 320 - 16, -200 + 16)
        );
    }

    #[test]
    fn a_free_position_is_restored_and_kept_on_screen() {
        let monitor = right();
        let size = (320, 240);
        assert_eq!(
            place(&monitor, Anchor::Free, size, 16, Some((2500, 100))),
            (2500, 100)
        );
        assert_eq!(
            place(&monitor, Anchor::Free, size, 16, Some((9000, 9000))),
            (1920 + 2560 - 320, -200 + 1440 - 240)
        );
        assert_eq!(
            place(&monitor, Anchor::Free, size, 16, Some((-50, -900))),
            (1920, -200)
        );
        assert_eq!(
            place(&monitor, Anchor::Free, size, 16, None),
            place(&monitor, Anchor::TopRight, size, 16, None)
        );
    }

    #[test]
    fn a_window_taller_than_the_screen_stays_at_the_top() {
        let small = monitor("tiny", 0, 0, 800, 200);
        assert_eq!(
            place(&small, Anchor::BottomRight, (320, 500), 16, None),
            (800 - 320 - 16, 0)
        );
    }

    #[test]
    fn dragging_into_a_corner_pins_it_there() {
        let monitor = left();
        let size = (320, 240);
        assert_eq!(snap_anchor(&monitor, (10, 20), size, 56), Anchor::TopLeft);
        assert_eq!(
            snap_anchor(&monitor, (1920 - 320 - 30, 10), size, 56),
            Anchor::TopRight
        );
        assert_eq!(
            snap_anchor(&monitor, (5, 1080 - 240 - 5), size, 56),
            Anchor::BottomLeft
        );
        assert_eq!(
            snap_anchor(&monitor, (1920 - 320, 1080 - 240), size, 56),
            Anchor::BottomRight
        );
    }

    #[test]
    fn dragging_elsewhere_leaves_it_free() {
        let monitor = left();
        let size = (320, 240);
        assert_eq!(snap_anchor(&monitor, (800, 400), size, 56), Anchor::Free);
        assert_eq!(snap_anchor(&monitor, (10, 400), size, 56), Anchor::Free);
        assert_eq!(snap_anchor(&monitor, (800, 10), size, 56), Anchor::Free);
    }

    #[test]
    fn snapping_works_on_an_offset_monitor() {
        let monitor = right();
        assert_eq!(
            snap_anchor(&monitor, (1930, -190), (320, 240), 56),
            Anchor::TopLeft
        );
        assert_eq!(
            snap_anchor(&monitor, (3000, 500), (320, 240), 56),
            Anchor::Free
        );
    }

    #[test]
    fn the_saved_monitor_wins_and_a_missing_one_falls_back_to_the_primary() {
        let monitors = [left(), right()];
        let key = right().key();
        assert_eq!(pick_monitor_index(&monitors, Some(&key), 0), Some(1));
        assert_eq!(
            pick_monitor_index(&monitors, Some("gone|0,0|1x1"), 1),
            Some(1)
        );
        assert_eq!(pick_monitor_index(&monitors, None, 0), Some(0));
        assert_eq!(pick_monitor_index(&monitors, None, 9), Some(1));
        assert_eq!(pick_monitor_index(&[], None, 0), None);
    }

    fn settings(anchor: Anchor) -> WidgetSettings {
        WidgetSettings {
            enabled: true,
            anchor,
            ..WidgetSettings::default()
        }
    }

    #[test]
    fn the_plan_hides_the_window_when_it_is_off_or_empty() {
        let monitors = [left()];
        let positions = HashMap::new();
        let off = plan(
            &WidgetSettings::default(),
            &monitors,
            0,
            1.0,
            200.0,
            &positions,
        );
        assert!(!off.visible);
        let empty = WidgetSettings {
            items: vec![],
            ..settings(Anchor::TopRight)
        };
        assert!(!plan(&empty, &monitors, 0, 1.0, 200.0, &positions).visible);
        assert!(!plan(&settings(Anchor::TopRight), &[], 0, 1.0, 200.0, &positions).visible);
    }

    #[test]
    fn the_plan_places_the_window_on_the_chosen_monitor() {
        let monitors = [left(), right()];
        let positions = HashMap::new();
        let mut wanted = settings(Anchor::BottomRight);
        wanted.monitor = Some(right().key());
        let planned = plan(&wanted, &monitors, 0, 1.0, 300.0, &positions);
        assert!(planned.visible);
        assert_eq!(planned.monitor_key, Some(right().key()));
        assert_eq!(
            planned.position,
            (1920 + 2560 - 320 - 16, -200 + 1440 - 300 - 16)
        );
        assert_eq!(planned.size, (320.0, 300.0));
    }

    #[test]
    fn the_plan_scales_the_margin_and_size_for_high_dpi() {
        let monitors = [monitor("hidpi", 0, 0, 3840, 2160)];
        let planned = plan(
            &settings(Anchor::TopRight),
            &monitors,
            0,
            2.0,
            200.0,
            &HashMap::new(),
        );
        assert_eq!(planned.position, (3840 - 640 - 32, 32));
        assert_eq!(planned.size, (320.0, 200.0));
    }

    #[test]
    fn the_plan_uses_the_saved_free_position_of_that_monitor() {
        let monitors = [left(), right()];
        let mut positions = HashMap::new();
        positions.insert(left().key(), (700, 300));
        positions.insert(right().key(), (2400, 50));
        let mut wanted = settings(Anchor::Free);
        wanted.monitor = Some(left().key());
        assert_eq!(
            plan(&wanted, &monitors, 0, 1.0, 200.0, &positions).position,
            (700, 300)
        );
        wanted.monitor = Some(right().key());
        assert_eq!(
            plan(&wanted, &monitors, 0, 1.0, 200.0, &positions).position,
            (2400, 50)
        );
    }

    #[test]
    fn a_vanished_monitor_moves_the_window_to_the_primary() {
        let monitors = [left()];
        let mut wanted = settings(Anchor::TopLeft);
        wanted.monitor = Some(right().key());
        let planned = plan(&wanted, &monitors, 0, 1.0, 200.0, &HashMap::new());
        assert_eq!(planned.monitor_key, Some(left().key()));
        assert_eq!(planned.position, (16, 16));
    }

    #[test]
    fn click_through_and_pinning_follow_the_settings() {
        let monitors = [left()];
        let positions = HashMap::new();
        let mut wanted = settings(Anchor::TopRight);
        let normal = plan(&wanted, &monitors, 0, 1.0, 200.0, &positions);
        assert!(!normal.ignore_cursor);
        assert!(normal.always_on_top);
        wanted.click_through = true;
        wanted.always_on_top = false;
        let ghost = plan(&wanted, &monitors, 0, 1.0, 200.0, &positions);
        assert!(ghost.ignore_cursor);
        assert!(!ghost.always_on_top);
        assert_eq!(ghost.position, normal.position);
    }

    #[test]
    fn heights_are_clamped_to_something_sensible() {
        assert_eq!(clamp_height(10.0), MIN_HEIGHT);
        assert_eq!(clamp_height(5000.0), MAX_HEIGHT);
        assert_eq!(clamp_height(250.4), 250.0);
        assert_eq!(clamp_height(f64::NAN), DEFAULT_HEIGHT);
        let tall = plan(
            &settings(Anchor::TopRight),
            &[left()],
            0,
            1.0,
            99_999.0,
            &HashMap::new(),
        );
        assert_eq!(tall.size.1, MAX_HEIGHT);
    }

    #[test]
    fn the_window_is_created_updated_and_closed_as_needed() {
        assert_eq!(lifecycle(true, false, false), Lifecycle::Create);
        assert_eq!(lifecycle(true, true, false), Lifecycle::Update);
        assert_eq!(lifecycle(false, true, false), Lifecycle::Close);
        assert_eq!(lifecycle(false, false, false), Lifecycle::Idle);
    }

    #[test]
    fn nothing_is_created_while_the_old_window_is_still_closing() {
        assert_eq!(lifecycle(true, true, true), Lifecycle::Wait);
        assert_eq!(lifecycle(true, false, true), Lifecycle::Wait);
        assert_eq!(lifecycle(false, true, true), Lifecycle::Wait);
        assert_eq!(lifecycle(false, false, true), Lifecycle::Idle);
    }

    #[test]
    fn a_tall_window_never_outgrows_a_short_screen() {
        let short = [monitor("laptop", 0, 0, 1366, 600)];
        let planned = plan(
            &settings(Anchor::BottomRight),
            &short,
            0,
            1.0,
            700.0,
            &HashMap::new(),
        );
        assert_eq!(planned.size.1, 600.0 - 32.0);
        assert_eq!(planned.position, (1366 - 320 - 16, 16));
        let scaled = [monitor("hidpi", 0, 0, 2560, 1200)];
        let planned = plan(
            &settings(Anchor::TopLeft),
            &scaled,
            0,
            2.0,
            700.0,
            &HashMap::new(),
        );
        assert_eq!(planned.size.1, 600.0 - 32.0);
    }

    #[test]
    fn our_own_moves_are_not_mistaken_for_a_drag() {
        assert!(!moved_by_user((100, 100), (100, 100)));
        assert!(!moved_by_user((100, 100), (102, 98)));
        assert!(moved_by_user((100, 100), (110, 100)));
        assert!(moved_by_user((100, 100), (100, 60)));
    }

    #[test]
    fn anchors_use_kebab_case_on_the_wire() {
        assert_eq!(json!(Anchor::BottomRight), json!("bottom-right"));
        let anchor: Anchor = serde_json::from_str("\"top-left\"").unwrap();
        assert_eq!(anchor, Anchor::TopLeft);
        assert!(serde_json::from_str::<Anchor>("\"TopLeft\"").is_err());
    }
}
