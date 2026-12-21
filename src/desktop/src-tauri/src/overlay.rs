use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::{
    AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};

use crate::settings;

pub const LABEL: &str = "overlay";
pub const WIDTH: f64 = 640.0;
pub const HEIGHT: f64 = 460.0;
const BLUR_GRACE: Duration = Duration::from_millis(350);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MonitorBox {
    pub name: String,
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

impl MonitorBox {
    pub fn key(&self) -> String {
        format!(
            "{}|{},{}|{}x{}",
            self.name, self.x, self.y, self.width, self.height
        )
    }

    fn contains(&self, x: i32, y: i32) -> bool {
        x >= self.x && x < self.x + self.width && y >= self.y && y < self.y + self.height
    }
}

pub fn pick_monitor(monitors: &[MonitorBox], cursor: Option<(i32, i32)>) -> Option<usize> {
    if monitors.is_empty() {
        return None;
    }
    cursor
        .and_then(|(x, y)| monitors.iter().position(|monitor| monitor.contains(x, y)))
        .or(Some(0))
}

pub fn place(monitor: &MonitorBox, saved: Option<(i32, i32)>, size: (i32, i32)) -> (i32, i32) {
    if let Some((x, y)) = saved {
        let fits = x >= monitor.x
            && y >= monitor.y
            && x + size.0 <= monitor.x + monitor.width
            && y + size.1 <= monitor.y + monitor.height;
        if fits {
            return (x, y);
        }
    }
    (
        monitor.x + (monitor.width - size.0) / 2,
        monitor.y + (monitor.height - size.1) / 2,
    )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    Show,
    Hide,
    Nothing,
}

#[derive(Debug, Default)]
pub struct Logic {
    visible: bool,
    shown_at: Option<Instant>,
}

impl Logic {
    pub fn is_visible(&self) -> bool {
        self.visible
    }

    pub fn show(&mut self, now: Instant) -> Action {
        self.visible = true;
        self.shown_at = Some(now);
        Action::Show
    }

    pub fn hide(&mut self) -> Action {
        if !self.visible {
            return Action::Nothing;
        }
        self.visible = false;
        self.shown_at = None;
        Action::Hide
    }

    pub fn blurred(&mut self, now: Instant, hide_on_blur: bool) -> Action {
        let settled = self
            .shown_at
            .is_some_and(|at| now.saturating_duration_since(at) >= BLUR_GRACE);
        if self.visible && hide_on_blur && settled {
            self.hide()
        } else {
            Action::Nothing
        }
    }
}

#[derive(Default)]
pub struct OverlayState {
    logic: Mutex<Logic>,
    positions: Mutex<HashMap<String, (i32, i32)>>,
}

impl OverlayState {
    pub fn with_positions(positions: HashMap<String, (i32, i32)>) -> Self {
        Self {
            logic: Mutex::new(Logic::default()),
            positions: Mutex::new(positions),
        }
    }

    fn logic(&self) -> std::sync::MutexGuard<'_, Logic> {
        self.logic.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn positions(&self) -> std::sync::MutexGuard<'_, HashMap<String, (i32, i32)>> {
        self.positions.lock().unwrap_or_else(|e| e.into_inner())
    }
}

pub fn create(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    let window = WebviewWindowBuilder::new(
        app,
        LABEL,
        WebviewUrl::App("index.html?view=overlay".into()),
    )
    .title("Jarvis")
    .inner_size(WIDTH, HEIGHT)
    .decorations(false)
    .transparent(true)
    .always_on_top(true)
    .skip_taskbar(true)
    .resizable(false)
    .shadow(false)
    .visible(false)
    .focused(false)
    .build()?;
    Ok(window)
}

fn monitors(app: &AppHandle) -> Vec<MonitorBox> {
    app.available_monitors()
        .unwrap_or_default()
        .iter()
        .map(|monitor| MonitorBox {
            name: monitor.name().cloned().unwrap_or_default(),
            x: monitor.position().x,
            y: monitor.position().y,
            width: monitor.size().width as i32,
            height: monitor.size().height as i32,
        })
        .collect()
}

fn cursor(app: &AppHandle) -> Option<(i32, i32)> {
    app.cursor_position()
        .ok()
        .map(|position| (position.x as i32, position.y as i32))
}

pub fn show(app: &AppHandle) {
    let Some(window) = app.get_webview_window(LABEL) else {
        return;
    };
    let state = app.state::<OverlayState>();
    state.logic().show(Instant::now());
    let boxes = monitors(app);
    if let Some(index) = pick_monitor(&boxes, cursor(app)) {
        let monitor = &boxes[index];
        let scale = window.scale_factor().unwrap_or(1.0);
        let size = (
            (WIDTH * scale).round() as i32,
            (HEIGHT * scale).round() as i32,
        );
        let saved = state.positions().get(&monitor.key()).copied();
        let (x, y) = place(monitor, saved, size);
        let _ = window.set_position(PhysicalPosition::new(x, y));
    }
    let _ = window.set_size(LogicalSize::new(WIDTH, HEIGHT));
    let _ = window.show();
    let _ = window.set_focus();
    let _ = app.emit_to(LABEL, "jarvis://overlay-shown", ());
}

pub fn hide(app: &AppHandle) {
    let Some(window) = app.get_webview_window(LABEL) else {
        return;
    };
    let state = app.state::<OverlayState>();
    remember_position(app, &window);
    if state.logic().hide() == Action::Hide {
        let _ = window.hide();
        let _ = app.emit_to(LABEL, "jarvis://overlay-hidden", ());
    }
}

pub fn toggle(app: &AppHandle) {
    let visible = app.state::<OverlayState>().logic().is_visible();
    if visible {
        hide(app);
    } else {
        show(app);
    }
}

pub fn on_blur(app: &AppHandle) {
    let hide_on_blur = settings::load(app).overlay_blur_hide;
    let action = app
        .state::<OverlayState>()
        .logic()
        .blurred(Instant::now(), hide_on_blur);
    if action == Action::Hide {
        if let Some(window) = app.get_webview_window(LABEL) {
            remember_position(app, &window);
            let _ = window.hide();
            let _ = app.emit_to(LABEL, "jarvis://overlay-hidden", ());
        }
    }
}

fn remember_position(app: &AppHandle, window: &WebviewWindow) {
    let Ok(position) = window.outer_position() else {
        return;
    };
    let boxes = monitors(app);
    let Some(index) = pick_monitor(&boxes, Some((position.x, position.y))) else {
        return;
    };
    let key = boxes[index].key();
    let state = app.state::<OverlayState>();
    let changed = {
        let mut positions = state.positions();
        let next = (position.x, position.y);
        let changed = positions.get(&key) != Some(&next);
        positions.insert(key.clone(), next);
        changed
    };
    if changed {
        let snapshot = state.positions().clone();
        settings::save_positions(app, &snapshot);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn monitor(name: &str, x: i32, width: i32) -> MonitorBox {
        MonitorBox {
            name: name.into(),
            x,
            y: 0,
            width,
            height: 1080,
        }
    }

    #[test]
    fn picks_the_monitor_under_the_cursor() {
        let monitors = [monitor("left", 0, 1920), monitor("right", 1920, 2560)];
        assert_eq!(pick_monitor(&monitors, Some((100, 100))), Some(0));
        assert_eq!(pick_monitor(&monitors, Some((2500, 900))), Some(1));
        assert_eq!(pick_monitor(&monitors, Some((9000, 9000))), Some(0));
        assert_eq!(pick_monitor(&monitors, None), Some(0));
        assert_eq!(pick_monitor(&[], Some((1, 1))), None);
    }

    #[test]
    fn centers_on_the_chosen_monitor() {
        let right = monitor("right", 1920, 2560);
        assert_eq!(place(&right, None, (640, 460)), (1920 + 960, 310));
    }

    #[test]
    fn restores_a_saved_position_that_still_fits() {
        let right = monitor("right", 1920, 2560);
        assert_eq!(place(&right, Some((2100, 200)), (640, 460)), (2100, 200));
    }

    #[test]
    fn ignores_a_saved_position_that_left_the_screen() {
        let right = monitor("right", 1920, 2560);
        assert_eq!(place(&right, Some((10, 200)), (640, 460)), (2880, 310));
        assert_eq!(place(&right, Some((4400, 200)), (640, 460)), (2880, 310));
    }

    #[test]
    fn monitor_keys_differ_by_layout() {
        assert_ne!(monitor("a", 0, 1920).key(), monitor("a", 1920, 1920).key());
    }

    #[test]
    fn show_then_hide() {
        let mut logic = Logic::default();
        let now = Instant::now();
        assert_eq!(logic.show(now), Action::Show);
        assert!(logic.is_visible());
        assert_eq!(logic.hide(), Action::Hide);
        assert!(!logic.is_visible());
        assert_eq!(logic.hide(), Action::Nothing);
    }

    #[test]
    fn blur_hides_only_when_enabled_and_settled() {
        let mut logic = Logic::default();
        let start = Instant::now();
        logic.show(start);
        assert_eq!(
            logic.blurred(start + Duration::from_millis(50), true),
            Action::Nothing
        );
        assert_eq!(
            logic.blurred(start + Duration::from_secs(1), false),
            Action::Nothing
        );
        assert!(logic.is_visible());
        assert_eq!(
            logic.blurred(start + Duration::from_secs(1), true),
            Action::Hide
        );
        assert!(!logic.is_visible());
        assert_eq!(
            logic.blurred(start + Duration::from_secs(2), true),
            Action::Nothing
        );
    }
}
