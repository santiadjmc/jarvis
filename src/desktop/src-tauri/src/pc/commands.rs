use std::sync::LazyLock;

use serde_json::Value;
use tauri::{AppHandle, Manager};

use super::calls::Calls;
use super::{Outcome, Params};
use crate::control::audit::summarize_args;
use crate::control::{kill, CallMeta, ControlState};

static CALLS: LazyLock<Calls> = LazyLock::new(Calls::default);

#[tauri::command]
pub fn pc_capabilities() -> Vec<String> {
    super::capabilities()
}

#[tauri::command]
pub async fn pc_execute(
    app: AppHandle,
    call_id: String,
    name: String,
    params: Value,
    session_id: Option<String>,
    risk: Option<String>,
) -> Outcome {
    let params: Params = match params {
        Value::Object(map) => map,
        Value::Null => Params::new(),
        _ => return Outcome::fail("params must be an object"),
    };
    let level = risk.clone();
    let meta = CallMeta {
        call_id: call_id.clone(),
        tool: name.clone(),
        session_id,
        risk,
        args: summarize_args(&Value::Object(params.clone())),
    };
    app.state::<ControlState>()
        .run_guarded(kill::global(), meta, move || {
            CALLS.once(&call_id, || {
                super::execute(&name, &params, level.as_deref())
            })
        })
        .await
}

#[cfg(target_os = "linux")]
#[tauri::command]
pub fn pc_screen_status() -> Value {
    super::screen::status(&super::env::Env::system())
}

#[cfg(not(target_os = "linux"))]
#[tauri::command]
pub fn pc_screen_status() -> Value {
    Value::Null
}

#[cfg(target_os = "linux")]
#[tauri::command]
pub fn pc_screen_config_set(config: Value) -> Result<Value, String> {
    use super::screen::config::{dir, ScreenConfig};
    let parsed: ScreenConfig = serde_json::from_value(config)
        .map_err(|e| format!("the screen settings are invalid: {e}"))?;
    let dir = dir().ok_or("the settings folder is not ready yet")?;
    let saved = parsed.save_to(dir)?;
    serde_json::to_value(saved).map_err(|e| e.to_string())
}

#[cfg(not(target_os = "linux"))]
#[tauri::command]
pub fn pc_screen_config_set(_config: Value) -> Result<Value, String> {
    Err("Screen capture settings only exist on Linux.".to_string())
}

#[cfg(target_os = "linux")]
#[tauri::command]
pub async fn pc_screen_consent(app: AppHandle) -> Result<Value, String> {
    if kill::global().is_killed() {
        return Err("Device control is switched off on this computer.".to_string());
    }
    let result = tokio::task::spawn_blocking(|| super::screen::consent(&super::env::Env::system()))
        .await
        .map_err(|e| format!("the permission request crashed: {e}"))?;
    let summary = match &result {
        Ok(_) => "screen sharing permission granted".to_string(),
        Err(error) => format!("screen sharing permission not granted: {error}"),
    };
    app.state::<ControlState>()
        .note("pc_screen_consent", "{}".into(), summary);
    result
}

#[cfg(not(target_os = "linux"))]
#[tauri::command]
pub async fn pc_screen_consent(_app: AppHandle) -> Result<Value, String> {
    Err("Screen sharing only exists on Linux.".to_string())
}

#[cfg(target_os = "linux")]
#[tauri::command]
pub fn pc_screen_forget(app: AppHandle) -> Result<(), String> {
    super::screen::forget()?;
    app.state::<ControlState>().note(
        "pc_screen_consent",
        "{}".into(),
        "screen sharing permission forgotten".into(),
    );
    Ok(())
}

#[cfg(not(target_os = "linux"))]
#[tauri::command]
pub fn pc_screen_forget(_app: AppHandle) -> Result<(), String> {
    Err("Screen sharing only exists on Linux.".to_string())
}
