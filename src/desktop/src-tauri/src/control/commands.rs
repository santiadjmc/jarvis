use serde::Serialize;
use tauri::{AppHandle, Manager, State};

use super::audit::{Check, Entry};
use super::kill;
use super::{ControlState, ControlStatus, DEFAULT_KILL_ACCELERATOR};
use crate::commands::CommandError;
use crate::hotkey::{self, Chord, Severity};
use crate::service::{HotkeyService, HotkeyStatus, RebindError};
use crate::settings;
use crate::shell;

type CommandResult<T> = Result<T, CommandError>;

pub struct ControlHotkey(pub HotkeyService);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditView {
    pub entries: Vec<Entry>,
    pub check: Check,
}

#[tauri::command]
pub fn control_status(state: State<'_, ControlState>) -> ControlStatus {
    state.status(kill::global())
}

#[tauri::command]
pub fn control_kill(app: AppHandle, source: Option<String>) -> ControlStatus {
    super::pull(&app, source.as_deref().unwrap_or("ui"));
    app.state::<ControlState>().status(kill::global())
}

#[tauri::command]
pub fn control_resume(app: AppHandle) -> ControlStatus {
    super::resume(&app);
    app.state::<ControlState>().status(kill::global())
}

#[tauri::command]
pub fn control_set_device(app: AppHandle, state: State<'_, ControlState>, device_id: String) {
    if device_id.trim().is_empty() {
        return;
    }
    state.set_device(device_id.trim());
    super::announce(&app);
}

#[tauri::command]
pub fn control_audit_recent(state: State<'_, ControlState>, limit: Option<usize>) -> AuditView {
    match state.log() {
        Some(log) => AuditView {
            entries: log.recent(limit.unwrap_or(25).min(200)),
            check: log.verify(),
        },
        None => AuditView {
            entries: Vec::new(),
            check: super::audit::verify_entries(&[]),
        },
    }
}

#[tauri::command]
pub fn control_audit_pending(state: State<'_, ControlState>, limit: Option<usize>) -> Vec<Entry> {
    let Some(log) = state.log() else {
        return Vec::new();
    };
    log.after(state.cursor(), limit.unwrap_or(100).min(200))
}

#[tauri::command]
pub fn control_audit_ack(state: State<'_, ControlState>, last_seq: u64) {
    state.set_cursor(last_seq);
}

#[tauri::command]
pub fn control_hotkey_status(service: State<'_, ControlHotkey>) -> HotkeyStatus {
    service.0.status()
}

#[tauri::command]
pub fn control_hotkey_set(
    app: AppHandle,
    service: State<'_, ControlHotkey>,
    accelerator: String,
) -> CommandResult<HotkeyStatus> {
    apply(&app, &service.0, &accelerator)
}

#[tauri::command]
pub fn control_hotkey_reset(
    app: AppHandle,
    service: State<'_, ControlHotkey>,
) -> CommandResult<HotkeyStatus> {
    apply(&app, &service.0, DEFAULT_KILL_ACCELERATOR)
}

fn apply(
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
    current.kill_hotkey = chord.canonical();
    shell::store_settings(app, current);
    Ok(status)
}
