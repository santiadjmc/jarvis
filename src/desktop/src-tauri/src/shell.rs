use std::sync::atomic::{AtomicBool, Ordering};

use tauri::{AppHandle, Emitter, Manager};

use crate::settings::{self, DesktopSettings};
use crate::tray;

pub const MAIN: &str = "main";
pub const NAVIGATE: &str = "jarvis://navigate";
pub const AUTONOMY_LOWER: &str = "jarvis://autonomy-lower";
pub const SETTINGS_CHANGED: &str = "jarvis://settings-changed";

#[derive(Default)]
pub struct ShellState {
    quitting: AtomicBool,
}

impl ShellState {
    pub fn is_quitting(&self) -> bool {
        self.quitting.load(Ordering::Relaxed)
    }

    pub fn begin_quit(&self) {
        self.quitting.store(true, Ordering::Relaxed);
    }
}

pub fn show_main(app: &AppHandle, view: Option<&str>) {
    if let Some(window) = app.get_webview_window(MAIN) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
    if let Some(view) = view {
        let _ = app.emit_to(MAIN, NAVIGATE, view);
    }
}

pub fn lower_autonomy(app: &AppHandle) {
    let _ = app.emit_to(MAIN, AUTONOMY_LOWER, ());
}

pub fn quit(app: &AppHandle) {
    app.state::<ShellState>().begin_quit();
    app.exit(0);
}

pub fn store_settings(app: &AppHandle, next: DesktopSettings) {
    if let Err(error) = settings::save(app, &next) {
        log::warn!("could not save desktop settings: {error}");
    }
    tray::sync_pause(app, next.notifications_paused);
    let _ = app.emit(SETTINGS_CHANGED, &next);
}
