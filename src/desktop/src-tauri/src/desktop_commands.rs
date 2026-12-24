use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_autostart::ManagerExt;

use crate::commands::CommandError;
use crate::hotkey::{self, Chord, Severity, Validation, DEFAULT_ACCELERATOR};
use crate::overlay;
use crate::service::{HotkeyService, HotkeyStatus, RebindError};
use crate::settings::{self, DesktopSettings, SettingsPatch};
use crate::shell::{self, SETTINGS_CHANGED};
use crate::tray::{self, Autonomy, TrayHandles, TrayState};

type CommandResult<T> = Result<T, CommandError>;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopInfo {
    settings: DesktopSettings,
    tray_available: bool,
    autostart: bool,
}

fn info(app: &AppHandle) -> DesktopInfo {
    DesktopInfo {
        settings: settings::load(app),
        tray_available: app.state::<TrayHandles>().available(),
        autostart: app.autolaunch().is_enabled().unwrap_or(false),
    }
}

#[tauri::command]
pub fn desktop_info(app: AppHandle) -> DesktopInfo {
    info(&app)
}

#[tauri::command]
pub fn desktop_settings_set(app: AppHandle, patch: SettingsPatch) -> DesktopInfo {
    let mut current = settings::load(&app);
    current.apply(&patch);
    shell::store_settings(&app, current);
    info(&app)
}

#[tauri::command]
pub fn autostart_set(app: AppHandle, enabled: bool) -> CommandResult<DesktopInfo> {
    let launcher = app.autolaunch();
    let result = if enabled {
        launcher.enable()
    } else {
        launcher.disable()
    };
    result.map_err(|error| CommandError::new("autostart_failed", error.to_string()))?;
    let _ = app.emit(SETTINGS_CHANGED, settings::load(&app));
    Ok(info(&app))
}

#[tauri::command]
pub fn hotkey_status(service: State<'_, HotkeyService>) -> HotkeyStatus {
    service.status()
}

#[tauri::command]
pub fn hotkey_validate(accelerator: String) -> Validation {
    hotkey::validate(&accelerator)
}

fn apply_hotkey(
    app: &AppHandle,
    service: &HotkeyService,
    accelerator: &str,
) -> CommandResult<HotkeyStatus> {
    let validation = hotkey::validate(accelerator);
    if let Some(error) = validation.error {
        return Err(CommandError::new("invalid_hotkey", error));
    }
    if let Some(conflict) = validation.conflict {
        if conflict.severity == Severity::Blocked {
            return Err(CommandError::new("hotkey_blocked", conflict.reason));
        }
    }
    let chord = Chord::parse(accelerator)
        .map_err(|error| CommandError::new("invalid_hotkey", error.to_string()))?;
    let status = service.rebind(app, chord).map_err(|error| match error {
        RebindError::InUse(message) => CommandError::new("hotkey_in_use", message),
        RebindError::Unavailable(message) => CommandError::new("hotkey_unavailable", message),
    })?;
    let mut current = settings::load(app);
    current.hotkey = chord.canonical();
    shell::store_settings(app, current);
    Ok(status)
}

#[tauri::command]
pub fn hotkey_set(
    app: AppHandle,
    service: State<'_, HotkeyService>,
    accelerator: String,
) -> CommandResult<HotkeyStatus> {
    apply_hotkey(&app, &service, &accelerator)
}

#[tauri::command]
pub fn hotkey_reset(
    app: AppHandle,
    service: State<'_, HotkeyService>,
) -> CommandResult<HotkeyStatus> {
    apply_hotkey(&app, &service, DEFAULT_ACCELERATOR)
}

#[tauri::command]
pub fn overlay_show(app: AppHandle) {
    overlay::show(&app);
}

#[tauri::command]
pub fn overlay_hide(app: AppHandle) {
    overlay::hide(&app);
}

#[tauri::command]
pub fn overlay_visible(app: AppHandle) -> bool {
    app.get_webview_window(overlay::LABEL)
        .is_some_and(|window| window.is_visible().unwrap_or(false))
}

#[tauri::command]
pub fn overlay_toggle(app: AppHandle) {
    overlay::toggle(&app);
}

#[tauri::command]
pub fn window_show_main(app: AppHandle, view: Option<String>) {
    shell::show_main(&app, view.as_deref());
}

#[tauri::command]
pub fn tray_set_state(app: AppHandle, state: TrayState) {
    tray::set_state(&app, state);
}

#[tauri::command]
pub fn tray_set_autonomy(app: AppHandle, level: Option<Autonomy>) {
    tray::set_autonomy(&app, level);
}

#[tauri::command]
pub fn tray_set_alerts(app: AppHandle, count: u32) {
    tray::set_alerts(&app, count);
}
