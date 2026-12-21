use serde_json::Value;
use tauri::State;

use super::schedule::BriefingSettings;
use super::service::{BriefingService, Due};
use crate::commands::CommandError;

type CommandResult<T> = Result<T, CommandError>;

#[tauri::command]
pub fn briefing_settings_get(service: State<'_, BriefingService>) -> BriefingSettings {
    service.settings()
}

#[tauri::command]
pub fn briefing_settings_set(
    service: State<'_, BriefingService>,
    settings: BriefingSettings,
) -> BriefingSettings {
    service.set_settings(settings)
}

#[tauri::command]
pub fn briefing_ready(service: State<'_, BriefingService>) -> Vec<Due> {
    service.ready()
}

#[tauri::command]
pub fn briefing_quiet_now(service: State<'_, BriefingService>) -> bool {
    service.quiet_now()
}

#[tauri::command]
pub fn briefing_now(service: State<'_, BriefingService>) {
    service.brief_now();
}

#[tauri::command]
pub fn briefing_publish(service: State<'_, BriefingService>, card: Value) -> CommandResult<()> {
    service
        .publish(card)
        .map_err(|error| CommandError::new("invalid_briefing", error.to_string()))
}

#[tauri::command]
pub fn briefing_current(service: State<'_, BriefingService>) -> Option<Value> {
    service.current()
}

#[tauri::command]
pub fn briefing_dismiss(service: State<'_, BriefingService>, id: String) {
    service.dismiss(&id);
}

#[tauri::command]
pub fn briefing_snooze(
    service: State<'_, BriefingService>,
    id: String,
    minutes: u32,
) -> Option<i64> {
    service.snooze(&id, minutes)
}
